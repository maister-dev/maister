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
  retryVerificationReadOnly?: string;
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
  canRetryVerification?: boolean;
};

type ProjectionState = {
  runId: string;
  initial: RunIsolationProjection;
  /** `undefined` = authorized refresh in flight (e.g. post-reconnect reauth); `null` = unavailable/refused. */
  value: RunIsolationProjection | null | undefined;
  needsReauth: boolean;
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
  canRetryVerification = false,
}: Props): ReactElement | null {
  const visible = useContext(InspectorVisibilityContext);
  const {
    isolationTick = 0,
    status,
    liveness,
    error: streamError,
  } = useRunPageStream(runId, false);
  const [projection, setProjection] = useState<ProjectionState | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryInFlight = useRef(false);
  const requestGenRef = useRef(0);
  const activeControllerRef = useRef<AbortController | null>(null);
  const wasDisconnectedRef = useRef(false);
  const lastFetchedTickRef = useRef<{
    runId: string;
    initial: RunIsolationProjection;
    tick: number;
  } | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<RetryFeedback | null>(
    null,
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  const lastRetryTriggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRestore = useRef(false);

  const streamDisconnected =
    status === "closed" &&
    (liveness === "reconnecting" ||
      liveness === "disconnected" ||
      Boolean(streamError));

  useEffect(() => {
    if (retrying || !pendingFocusRestore.current) return;
    pendingFocusRestore.current = false;
    if (lastRetryTriggerRef.current?.isConnected) {
      lastRetryTriggerRef.current.focus();
    } else {
      sectionRef.current?.focus();
    }
  }, [retrying]);

  // Abort any in-flight request when switching runs or unmounting.
  useEffect(() => {
    wasDisconnectedRef.current = false;
    lastFetchedTickRef.current = null;

    return () => {
      activeControllerRef.current?.abort();
      activeControllerRef.current = null;
      requestGenRef.current += 1;
      retryInFlight.current = false;
    };
  }, [runId, initial]);

  // On stream disconnect, immediately invalidate any in-flight request and
  // require fresh authorization before showing proof again after reconnect.
  useEffect(() => {
    if (!streamDisconnected) return;
    wasDisconnectedRef.current = true;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    requestGenRef.current += 1;
    setProjection({
      runId,
      initial,
      value: null,
      needsReauth: true,
    });
  }, [initial, runId, streamDisconnected]);

  useEffect(() => {
    if (!visible || status !== "open") return;
    const reconnected = wasDisconnectedRef.current;
    const prevTick =
      lastFetchedTickRef.current?.runId === runId &&
      lastFetchedTickRef.current.initial === initial
        ? lastFetchedTickRef.current.tick
        : 0;
    const tickAdvanced = isolationTick > 0 && isolationTick !== prevTick;

    if (!reconnected && !tickAdvanced) return;

    activeControllerRef.current?.abort();
    const controller = new AbortController();

    activeControllerRef.current = controller;
    const generation = ++requestGenRef.current;
    const { signal } = controller;

    if (reconnected) {
      // Never flash cached proof on reconnect before fresh authorization completes.
      setProjection({
        runId,
        initial,
        value: undefined,
        needsReauth: true,
      });
    }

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

      if (!signal.aborted && generation === requestGenRef.current) {
        wasDisconnectedRef.current = false;
        lastFetchedTickRef.current = { runId, initial, tick: isolationTick };
        setProjection({
          runId,
          initial,
          value,
          needsReauth: false,
        });
      }
    }

    void read();

    return () => {
      controller.abort();
      if (activeControllerRef.current === controller)
        activeControllerRef.current = null;
    };
  }, [initial, isolationTick, runId, status, visible]);

  async function handleRetryVerification(
    trigger: HTMLElement | null,
  ): Promise<void> {
    if (!canRetryVerification || retryInFlight.current) return;
    retryInFlight.current = true;
    lastRetryTriggerRef.current = trigger;
    setRetrying(true);
    setRetryFeedback(null);

    activeControllerRef.current?.abort();
    const controller = new AbortController();

    activeControllerRef.current = controller;
    const generation = ++requestGenRef.current;
    const { signal } = controller;

    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/isolation/retry-verification`,
        { method: "POST", cache: "no-store", signal },
      );

      if (signal.aborted || generation !== requestGenRef.current) return;

      if (!response.ok) {
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404
        ) {
          setProjection({
            runId,
            initial,
            value: null,
            needsReauth: false,
          });
        }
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

      if (signal.aborted || generation !== requestGenRef.current) return;

      if (isolation?.version === 1 && Array.isArray(isolation.slots)) {
        setProjection({
          runId,
          initial,
          value: isolation,
          needsReauth: false,
        });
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
      if (signal.aborted || generation !== requestGenRef.current) return;
      setRetryFeedback({
        runId,
        tone: "alert",
        message: labels.retryVerificationError,
      });
    } finally {
      if (activeControllerRef.current === controller)
        activeControllerRef.current = null;
      retryInFlight.current = false;
      pendingFocusRestore.current = true;
      setRetrying(false);
    }
  }

  const hasProjectionForContext =
    projection?.runId === runId && projection.initial === initial;
  const evidence: RunIsolationProjection | null | undefined = streamDisconnected
    ? null
    : hasProjectionForContext
      ? projection.needsReauth
        ? undefined
        : projection.value
      : initial;

  if (evidence?.slots.length === 0) return null;

  const hasRetryableSlot = Boolean(
    evidence?.slots.some((slot) => slot.action === "retry_verification"),
  );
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
        <>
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
              </li>
            ))}
          </ul>
          {hasRetryableSlot ? (
            canRetryVerification ? (
              <div className="mt-2 border-t border-line pt-2">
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
            ) : labels.retryVerificationReadOnly ? (
              <p
                className="mt-2 border-t border-line pt-2 text-xs text-mute"
                role="note"
              >
                {labels.retryVerificationReadOnly}
              </p>
            ) : null
          ) : null}
        </>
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
