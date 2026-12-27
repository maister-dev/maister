"use client";

import type {
  RunIsolationProjection,
  RunIsolationSlot,
  RunIsolationSnapshot,
} from "@/lib/execution-isolation/run-projection-contract";
import type { ReactElement } from "react";

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import {
  InspectorVisibilityContext,
  SharedIsolationStreamContext,
  useRunPageStream,
} from "@/components/runs/run-stream-provider";
import { awaitsIsolationRetirement } from "@/lib/execution-isolation/run-projection-contract";
import { subscribeDocumentVisibility } from "@/lib/sse-visibility";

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
  initialKey: string;
  /** `undefined` = authorized refresh in flight (e.g. post-reconnect reauth); `null` = unavailable/refused. */
  value: RunIsolationProjection | null | undefined;
  canRetryVerification: boolean;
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
  canRetryVerification: initialCanRetry = false,
}: Props): ReactElement | null {
  const visible = useContext(InspectorVisibilityContext);
  const [documentHidden, setDocumentHidden] = useState(false);
  const pageStream = useRunPageStream(runId, false);
  const shared = useContext(SharedIsolationStreamContext);
  const subscription = shared?.runIds.includes(runId) ? shared : null;
  const onRetired = subscription?.onRetired;
  const {
    isolationTick = 0,
    status,
    liveness,
    error: streamError,
  } = subscription?.stream ?? pageStream;
  const initialKey = JSON.stringify([initial, initialCanRetry]);
  const committedContext = useRef({ runId, initialKey });
  const [projection, setProjection] = useState<ProjectionState | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryInFlight = useRef(false);
  const requestGenRef = useRef(0);
  const lastAppliedGenRef = useRef(0);
  const readControllerRef = useRef<AbortController | null>(null);
  const retryControllerRef = useRef<AbortController | null>(null);
  const wasDisconnectedRef = useRef(false);
  const lastFetchedTickRef = useRef<{
    runId: string;
    tick: number;
  } | null>(null);
  const [retryFeedback, setRetryFeedback] = useState<RetryFeedback | null>(
    null,
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  const lastRetryTriggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRestore = useRef(false);

  const streamDisconnected =
    documentHidden ||
    (status === "closed" &&
      (liveness === "reconnecting" ||
        liveness === "disconnected" ||
        Boolean(streamError)));

  // The stream intentionally closes without a transport error on tab hide.
  // Invalidate proof even for terminal assignment cards without a live socket.
  useEffect(
    () =>
      subscribeDocumentVisibility({
        onHide: () => setDocumentHidden(true),
        onShow: () => setDocumentHidden(false),
        syncInitialHidden: true,
      }),
    [],
  );

  useEffect(() => {
    if (retrying || !pendingFocusRestore.current) return;
    pendingFocusRestore.current = false;
    if (lastRetryTriggerRef.current?.isConnected) {
      lastRetryTriggerRef.current.focus();
    } else {
      sectionRef.current?.focus();
    }
  }, [retrying]);

  // Abort any in-flight requests strictly when switching runs or unmounting.
  // Never abort manual POSTs or reset state on router.refresh() fresh `initial` refs.
  useEffect(() => {
    wasDisconnectedRef.current = false;
    lastFetchedTickRef.current = null;

    return () => {
      readControllerRef.current?.abort();
      readControllerRef.current = null;
      retryControllerRef.current?.abort();
      retryControllerRef.current = null;
      lastAppliedGenRef.current = ++requestGenRef.current;
      retryInFlight.current = false;
    };
  }, [runId]);

  // R4-13: when a genuinely newer server-rendered `initial` projection arrives
  // for the same Run, supersede earlier in-flight requests so a delayed GET or
  // retry response cannot overwrite the newer server snapshot. Same-content
  // fresh `initial` object refs keep an identical `initialKey` (preserving R3-14).
  useLayoutEffect(() => {
    const prev = committedContext.current;

    committedContext.current = { runId, initialKey };
    if (prev.runId !== runId || prev.initialKey === initialKey) return;
    if (wasDisconnectedRef.current) return;

    readControllerRef.current?.abort();
    readControllerRef.current = null;
    lastAppliedGenRef.current = ++requestGenRef.current;
    setRetryFeedback(null);
    setProjection((current) => (current?.needsReauth ? current : null));
  }, [runId, initialKey]);

  // On stream disconnect, immediately invalidate any in-flight request and
  // require fresh authorization before showing proof again after reconnect.
  useEffect(() => {
    if (!streamDisconnected) return;
    wasDisconnectedRef.current = true;
    readControllerRef.current?.abort();
    readControllerRef.current = null;
    retryControllerRef.current?.abort();
    retryControllerRef.current = null;
    retryInFlight.current = false;
    lastAppliedGenRef.current = ++requestGenRef.current;
    setProjection({
      runId,
      initialKey: committedContext.current.initialKey,
      value: null,
      canRetryVerification: false,
      needsReauth: true,
    });
  }, [runId, streamDisconnected]);

  function startSnapshotRead(options: {
    tick?: number;
    reconnected?: boolean;
  }): () => void {
    readControllerRef.current?.abort();
    const controller = new AbortController();

    readControllerRef.current = controller;
    const generation = ++requestGenRef.current;
    const startedInitialKey = committedContext.current.initialKey;
    const { signal } = controller;

    if (options.reconnected) {
      // Never flash cached proof on reconnect before fresh authorization completes.
      setProjection({
        runId,
        initialKey: startedInitialKey,
        value: undefined,
        canRetryVerification: false,
        needsReauth: true,
      });
    }

    async function read(): Promise<void> {
      let value: RunIsolationProjection | null = null;
      let canRetry = false;

      try {
        const response = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/isolation`,
          { signal, cache: "no-store" },
        );

        if (response.ok) {
          const { isolation, canRetryVerification } =
            (await response.json()) as Partial<RunIsolationSnapshot>;

          if (isolation?.version === 1 && Array.isArray(isolation.slots)) {
            value = isolation;
            canRetry = canRetryVerification === true;
          }
        }
      } catch {
        // Hide the earlier proof when the authorized snapshot cannot be read.
      }

      if (!signal.aborted && generation >= lastAppliedGenRef.current) {
        if (
          options.reconnected ||
          !canRetry ||
          !value?.slots.some((slot) => slot.action === "retry_verification")
        )
          setRetryFeedback(null);
        if (startedInitialKey !== committedContext.current.initialKey) {
          if (options.reconnected) {
            lastAppliedGenRef.current = generation;
            wasDisconnectedRef.current = false;
            if (options.tick !== undefined) {
              lastFetchedTickRef.current = { runId, tick: options.tick };
            }
            // Newer server-rendered `initial` arrived while re-authorizing:
            // show it when re-auth succeeded, otherwise stay redacted.
            setProjection(
              value !== null
                ? null
                : {
                    runId,
                    initialKey: committedContext.current.initialKey,
                    value: null,
                    canRetryVerification: false,
                    needsReauth: false,
                  },
            );
          }

          return;
        }
        lastAppliedGenRef.current = generation;
        wasDisconnectedRef.current = false;
        if (options.tick !== undefined) {
          lastFetchedTickRef.current = { runId, tick: options.tick };
        }
        setProjection({
          runId,
          initialKey: startedInitialKey,
          value,
          canRetryVerification: canRetry,
          needsReauth: false,
        });
      }
    }

    void read();

    return () => {
      controller.abort();
      if (readControllerRef.current === controller)
        readControllerRef.current = null;
    };
  }

  useEffect(() => {
    if (!visible || streamDisconnected) return;
    const reconnected = wasDisconnectedRef.current;

    if (status !== "open" && !(reconnected && liveness === "closed")) return;
    const prevTick =
      lastFetchedTickRef.current?.runId === runId
        ? lastFetchedTickRef.current.tick
        : 0;
    const tickAdvanced = isolationTick > 0 && isolationTick !== prevTick;

    if (!reconnected && !tickAdvanced) return;

    return startSnapshotRead({ tick: isolationTick, reconnected });
  }, [isolationTick, liveness, runId, status, streamDisconnected, visible]);

  async function handleRetryVerification(
    trigger: HTMLElement | null,
  ): Promise<void> {
    if (!canRetryVerification || retryInFlight.current) return;
    retryInFlight.current = true;
    lastRetryTriggerRef.current = trigger;
    setRetrying(true);
    setRetryFeedback(null);

    // Cancel any older background GET so it cannot race ahead of our POST,
    // while keeping retryControllerRef independent from future tick refreshes.
    readControllerRef.current?.abort();
    readControllerRef.current = null;
    retryControllerRef.current?.abort();
    const controller = new AbortController();

    retryControllerRef.current = controller;
    const generation = ++requestGenRef.current;
    const startedInitialKey = committedContext.current.initialKey;
    const { signal } = controller;

    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/isolation/retry-verification`,
        { method: "POST", cache: "no-store", signal },
      );

      if (
        signal.aborted ||
        generation < lastAppliedGenRef.current ||
        startedInitialKey !== committedContext.current.initialKey
      )
        return;

      if (!response.ok) {
        lastAppliedGenRef.current = generation;
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404
        ) {
          setProjection({
            runId,
            initialKey: startedInitialKey,
            value: null,
            canRetryVerification: false,
            needsReauth: false,
          });
          // A denied mutation may leave the reader's access intact.
          if (response.status !== 401) startSnapshotRead({});
        } else if (response.status === 409) {
          // Scope may no longer be held; refresh authoritative projection.
          startSnapshotRead({});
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

      if (
        signal.aborted ||
        generation < lastAppliedGenRef.current ||
        startedInitialKey !== committedContext.current.initialKey
      )
        return;

      lastAppliedGenRef.current = generation;
      if (isolation?.version === 1 && Array.isArray(isolation.slots)) {
        setProjection({
          runId,
          initialKey: startedInitialKey,
          value: isolation,
          canRetryVerification,
          needsReauth: false,
        });
        // A concurrent worker can settle the last held scope before the
        // accepted retry reads its snapshot. No later wake is guaranteed.
        if (
          response.status === 202 &&
          !isolation.slots.some(
            ({ retirement }) => retirement === "held" || retirement === "pending",
          )
        )
          return;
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
      if (signal.aborted || generation < lastAppliedGenRef.current) return;
      setRetryFeedback({
        runId,
        tone: "alert",
        message: labels.retryVerificationError,
      });
    } finally {
      if (retryControllerRef.current === controller)
        retryControllerRef.current = null;
      retryInFlight.current = false;
      pendingFocusRestore.current = true;
      setRetrying(false);
    }
  }

  const hasProjectionForContext =
    projection?.runId === runId &&
    (projection.initialKey === initialKey || projection.needsReauth);
  const canRetryVerification = hasProjectionForContext
    ? projection.canRetryVerification
    : initialCanRetry;
  const evidence: RunIsolationProjection | null | undefined = streamDisconnected
    ? null
    : hasProjectionForContext
      ? projection.needsReauth
        ? undefined
        : projection.value
      : initial;

  useEffect(() => {
    if (
      evidence &&
      !awaitsIsolationRetirement(evidence) &&
      evidence.slots.some((slot) => slot.retirement === "verified")
    )
      onRetired?.(runId);
  }, [evidence, onRetired, runId]);

  if (evidence?.slots.length === 0) return null;

  const hasRetryableSlot = Boolean(
    evidence?.slots.some((slot) => slot.action === "retry_verification"),
  );
  const activeFeedback =
    !streamDisconnected &&
    !projection?.needsReauth &&
    retryFeedback?.runId === runId
      ? retryFeedback
      : null;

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
