"use client";

import type {
  RunIsolationProjection,
  RunIsolationSlot,
} from "@/lib/execution-isolation/run-projection-contract";
import type { ReactElement } from "react";

import { useContext, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import {
  InspectorVisibilityContext,
  useRunPageStream,
} from "@/components/runs/run-stream-provider";

export type RunIsolationInspectorLabels = {
  heading: string;
  unavailable: string;
  checking: string;
  retryVerification: string;
  retryingVerification: string;
  retryVerificationSuccess: string;
  retryVerificationPending: string;
  retryVerificationError: string;
  class: Record<RunIsolationSlot["class"], string>;
  status: Record<RunIsolationSlot["status"], string>;
  os: Record<NonNullable<RunIsolationSlot["os"]>, string>;
  workspace: Record<NonNullable<RunIsolationSlot["workspace"]>, string>;
  retirement: Record<RunIsolationSlot["retirement"], string>;
  limitingLayer: Record<NonNullable<RunIsolationSlot["limitingLayer"]>, string>;
  action: Record<NonNullable<RunIsolationSlot["action"]>, string>;
};

type Props = {
  runId: string;
  initial: RunIsolationProjection;
  labels: RunIsolationInspectorLabels;
};

type Refresh = {
  runId: string;
  initial: RunIsolationProjection;
  tick: number;
  value: RunIsolationProjection | null;
};

type ManualOverride = {
  runId: string;
  initial: RunIsolationProjection;
  value: RunIsolationProjection;
};

type RetryFeedback = {
  runId: string;
  tone: "status" | "alert";
  message: string;
};

const STATUS_TONE: Record<RunIsolationSlot["status"], StatusChipTone> = {
  requested: "attention",
  verified: "good",
  unavailable: "danger",
  unverified: "neutral",
};

const STATUS_GLYPH: Record<RunIsolationSlot["status"], string> = {
  requested: "▲",
  verified: "✓",
  unavailable: "✗",
  unverified: "·",
};

const RETIREMENT_TONE: Record<RunIsolationSlot["retirement"], StatusChipTone> =
  {
    not_started: "muted",
    active: "info",
    pending: "attention",
    verified: "good",
    held: "danger",
    unknown: "muted",
  };

const RETIREMENT_GLYPH: Record<RunIsolationSlot["retirement"], string> = {
  not_started: "·",
  active: "·",
  pending: "▲",
  verified: "✓",
  held: "✗",
  unknown: "·",
};

export function RunIsolationInspector({
  runId,
  initial,
  labels,
}: Props): ReactElement | null {
  const visible = useContext(InspectorVisibilityContext);
  const {
    isolationTick = 0,
    status,
    liveness,
    error: streamError,
  } = useRunPageStream(runId, false);
  const [refresh, setRefresh] = useState<Refresh | null>(null);
  const [manualOverride, setManualOverride] = useState<ManualOverride | null>(
    null,
  );
  const [retrying, setRetrying] = useState(false);
  const retryInFlight = useRef(false);
  const [retryFeedback, setRetryFeedback] = useState<RetryFeedback | null>(
    null,
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  const lastRetryTriggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRestore = useRef(false);

  useEffect(() => {
    if (retrying || !pendingFocusRestore.current) return;
    pendingFocusRestore.current = false;
    if (lastRetryTriggerRef.current?.isConnected) {
      lastRetryTriggerRef.current.focus();
    } else {
      sectionRef.current?.focus();
    }
  }, [retrying]);

  useEffect(() => {
    if (!visible || status !== "open" || isolationTick === 0) return;

    const controller = new AbortController();
    const { signal } = controller;

    async function read(): Promise<void> {
      let value: RunIsolationProjection | null = null;

      try {
        const response = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/isolation`,
          { signal, cache: "no-store" },
        );

        if (response.ok) {
          const { isolation } = (await response.json()) as {
            isolation?: RunIsolationProjection;
          };

          if (isolation?.version === 1 && Array.isArray(isolation.slots))
            value = isolation;
        }
      } catch {
        // Hide the earlier proof when the authorized snapshot cannot be read.
      }

      if (!signal.aborted) {
        setRefresh({ runId, initial, tick: isolationTick, value });
        setManualOverride((current) =>
          current?.runId === runId && current.initial === initial
            ? null
            : current,
        );
      }
    }

    void read();

    return () => controller.abort();
  }, [initial, isolationTick, runId, status, visible]);

  async function handleRetryVerification(
    trigger: HTMLElement | null,
  ): Promise<void> {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    lastRetryTriggerRef.current = trigger;
    setRetrying(true);
    setRetryFeedback(null);

    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/isolation/retry-verification`,
        { method: "POST", cache: "no-store" },
      );

      if (!response.ok) {
        setRetryFeedback({
          runId,
          tone: "alert",
          message: labels.retryVerificationError,
        });

        return;
      }

      const { isolation } = (await response.json()) as {
        isolation?: RunIsolationProjection;
      };

      if (isolation?.version === 1 && Array.isArray(isolation.slots)) {
        setManualOverride({ runId, initial, value: isolation });
      }

      setRetryFeedback({
        runId,
        tone: "status",
        message:
          response.status === 200
            ? labels.retryVerificationSuccess
            : labels.retryVerificationPending,
      });
    } catch {
      setRetryFeedback({
        runId,
        tone: "alert",
        message: labels.retryVerificationError,
      });
    } finally {
      retryInFlight.current = false;
      pendingFocusRestore.current = true;
      setRetrying(false);
    }
  }

  const streamDisconnected =
    status === "closed" &&
    (liveness === "reconnecting" ||
      liveness === "disconnected" ||
      Boolean(streamError));
  const hasRefreshForContext =
    refresh?.runId === runId && refresh.initial === initial;
  const hasOverrideForContext =
    manualOverride?.runId === runId && manualOverride.initial === initial;
  const evidence = streamDisconnected
    ? null
    : hasOverrideForContext
      ? manualOverride.value
      : hasRefreshForContext
        ? refresh.value
        : initial;

  if (evidence?.slots.length === 0) return null;

  const activeFeedback =
    retryFeedback?.runId === runId ? retryFeedback : null;

  return (
    <section
      ref={sectionRef}
      aria-label={labels.heading}
      className="mb-2 rounded-[6px] border border-line bg-paper p-2 focus:outline-none"
      data-testid="run-isolation-inspector"
      tabIndex={-1}
    >
      <h3 className="font-mono text-[10px] uppercase text-mute">
        {labels.heading}
      </h3>
      {evidence ? (
        <ul className="mt-2 flex list-none flex-col gap-2 p-0 text-[13px] text-ink">
          {evidence.slots.map((slot) => (
            <li
              key={slot.slotKey}
              className="flex flex-col gap-1 border-b border-line pb-2 last:border-0 last:pb-0"
            >
              <div>
                <StatusChip
                  casing="normal"
                  className="max-w-full whitespace-normal text-left"
                  tone={STATUS_TONE[slot.status]}
                >
                  <span aria-hidden="true">{STATUS_GLYPH[slot.status]}</span>
                  <span>
                    {labels.class[slot.class]} · {labels.status[slot.status]}
                  </span>
                </StatusChip>
              </div>
              {slot.os ? <p>{labels.os[slot.os]}</p> : null}
              {slot.workspace ? (
                <p>{labels.workspace[slot.workspace]}</p>
              ) : null}
              {slot.class === "isolated" ? (
                <div>
                  <StatusChip
                    casing="normal"
                    className="max-w-full whitespace-normal text-left"
                    size="sm"
                    tone={RETIREMENT_TONE[slot.retirement]}
                  >
                    <span aria-hidden="true">
                      {RETIREMENT_GLYPH[slot.retirement]}
                    </span>
                    <span>{labels.retirement[slot.retirement]}</span>
                  </StatusChip>
                </div>
              ) : null}
              {slot.limitingLayer ? (
                <p>{labels.limitingLayer[slot.limitingLayer]}</p>
              ) : null}
              {slot.action ? <p>{labels.action[slot.action]}</p> : null}
              {slot.action === "retry_verification" ? (
                <div className="pt-1">
                  <Button
                    disabled={retrying}
                    isDisabled={retrying}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={(event) =>
                      void handleRetryVerification(
                        event.currentTarget as HTMLElement,
                      )
                    }
                  >
                    {retrying
                      ? labels.retryingVerification
                      : labels.retryVerification}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[13px] text-mute" role="status">
          {evidence === null ? labels.unavailable : labels.checking}
        </p>
      )}
      {activeFeedback ? (
        <p
          className={
            activeFeedback.tone === "alert"
              ? "mt-2 text-xs text-danger"
              : "mt-2 text-xs text-mute"
          }
          role={activeFeedback.tone}
        >
          {activeFeedback.message}
        </p>
      ) : null}
    </section>
  );
}
