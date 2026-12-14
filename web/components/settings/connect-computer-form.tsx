"use client";

import type { FormEvent, ReactElement } from "react";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { useBrowserObservation } from "./use-browser-observation";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { buttonRecipe } from "@/components/ui/primitives";
import { TextField } from "@/components/ui/text-field";
import { useIsClient } from "@/lib/use-is-client";
import {
  browserReview,
  terminalStates,
  type BrowserReview as Review,
  type BrowserObservation,
} from "@/lib/execution-host/browser-review-wire";

type Action = Readonly<
  { mode: "bound"; flowToken: string } | { mode: "manual"; userCode: string }
>;
type Decision = "connect" | "reject";
type RequestKind = "review" | Decision;
type StreamState = BrowserObservation["state"];
type Status =
  | StreamState
  | "loading"
  | "enterCode"
  | "unavailable"
  | "rateLimited"
  | "requestFailed";
type Observation = { state: Status; hostId?: string };
type RetryableFailure = "requestFailed" | "rateLimited";

const headers = {
  "content-type": "application/json",
  "x-maister-host-auth": "1",
};

function responseState(
  status: number,
): "rateLimited" | "expired" | "requestFailed" | "unavailable" {
  if (status === 429) return "rateLimited";
  if (status === 410) return "expired";
  if (status >= 500) return "requestFailed";

  return "unavailable";
}

// Only the public stream locator survives a reload of this history entry.
// The server requires the matching HttpOnly cookie and the original session.
function rememberOutcome(reviewId: string | null): void {
  // The app router can replace custom history state during hydration.
  const url = new URL(window.location.href);

  url.hash = reviewId ? "review=" + reviewId : "";
  window.history.replaceState(window.history.state, "", url);
}

export function ConnectComputerForm({
  flow,
  sessionTag,
  signOutAction,
}: {
  flow: string | null;
  sessionTag: string;
  signOutAction: () => Promise<void>;
}): ReactElement {
  const t = useTranslations("connectComputer");
  const router = useRouter();
  const ready = useIsClient();
  const disclosureId = useId();
  const reconnectId = useId();
  const [review, setReview] = useState<Review | null>(null);
  const [observation, setObservation] = useState<Observation>({
    state: flow ? "loading" : "enterCode",
  });
  const [watchId, setWatchId] = useState<string | null>(null);
  const [pending, setPending] = useState<RequestKind | null>(null);
  const [wrongAccount, setWrongAccount] = useState(false);
  const [code, setCode] = useState("");
  const [invalidCode, setInvalidCode] = useState(false);
  const [decisionError, setDecisionError] = useState<RetryableFailure | null>(
    null,
  );
  const observed = useRef(observation);
  const newestRevision = useRef(0n);
  const request = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const status = useRef<HTMLParagraphElement>(null);

  function publish(next: Observation): void {
    observed.current = next;
    setObservation(next);
  }

  function beginRequest(kind: RequestKind): AbortController | null {
    if (!ready || request.current) return null;
    const controller = new AbortController();

    request.current = controller;
    setPending(kind);

    return controller;
  }

  function finishRequest(controller: AbortController): void {
    if (request.current !== controller) return;
    request.current = null;
    setPending(null);
  }

  function retireReview(state: Observation): void {
    request.current?.abort();
    request.current = null;
    setPending(null);
    setWatchId(null);
    setReview(null);
    if (state.state !== "rejected") setWrongAccount(false);
    setDecisionError(null);
    setInvalidCode(false);
    setCode("");
    publish(state);
  }

  async function readReview(input: Action): Promise<void> {
    const controller = beginRequest("review");

    if (!controller) return;
    setInvalidCode(false);
    if (input.mode === "manual") {
      rememberOutcome(null);
      publish({ state: "enterCode" });
    }
    try {
      const response = await fetch("/api/me/host-authorization/review", {
        method: "POST",
        headers: { ...headers, "x-maister-review-session": sessionTag },
        body: JSON.stringify(input),
        redirect: "error",
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          retireReview({ state: "unavailable" });
          router.refresh();
        } else {
          publish({ state: responseState(response.status) });
          setInvalidCode(
            input.mode === "manual" &&
              [404, 409, 410].includes(response.status),
          );
        }

        return;
      }
      const result = browserReview.parse(await response.json());

      if (controller.signal.aborted) return;
      setCode("");
      setReview(result);
      setWatchId(result.reviewId);
      newestRevision.current = BigInt(result.reviewRevision);
      publish({ state: "reviewing" });
    } catch {
      if (!controller.signal.aborted) publish({ state: "requestFailed" });
    } finally {
      finishRequest(controller);
    }
  }

  const resume = useEffectEvent(() => {
    const saved = browserReview.shape.reviewId.safeParse(
      new URLSearchParams(window.location.hash.slice(1)).get("review"),
    );

    if (saved.success) {
      publish({ state: "loading" });
      setWatchId(saved.data);
    } else if (flow) void readReview({ mode: "bound", flowToken: flow });
  });
  const clearCachedReview = useEffectEvent(() =>
    retireReview({ state: "unavailable" }),
  );
  const refreshCachedSession = useEffectEvent(() => router.refresh());

  useEffect(() => {
    if (!ready) return;
    let active = true;

    // Start after the simulated Strict Mode cleanup so one-use review is sent once.
    queueMicrotask(() => {
      if (active) resume();
    });

    return () => {
      active = false;
    };
  }, [flow, ready]);

  useEffect(() => {
    function clearOnHide(): void {
      clearCachedReview();
    }

    function clearOnRestore(event: PageTransitionEvent): void {
      if (!event.persisted) return;
      clearCachedReview();
      refreshCachedSession();
    }

    window.addEventListener("pagehide", clearOnHide);
    window.addEventListener("pageshow", clearOnRestore);

    return () => {
      window.removeEventListener("pagehide", clearOnHide);
      window.removeEventListener("pageshow", clearOnRestore);
      request.current?.abort();
      request.current = null;
    };
  }, []);

  useEffect(() => {
    if (review) heading.current?.focus();
  }, [review]);

  const expire = useEffectEvent(() => {
    if (observed.current.state === "reviewing")
      retireReview({ state: "expired" });
  });

  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(
      () => expire(),
      Math.max(0, Date.parse(review.expiresAt) - Date.now()),
    );

    return () => clearTimeout(timer);
  }, [review]);

  const { liveness, reconnect } = useBrowserObservation(watchId, {
    onLive() {
      if (document.activeElement?.id === reconnectId)
        (heading.current ?? status.current)?.focus();
    },
    onState(next) {
      if (next.revision < newestRevision.current) return false;
      newestRevision.current = next.revision;
      const snapshot = {
        state: next.state,
        hostId: "hostId" in next ? next.hostId : undefined,
      };

      if (terminalStates.some((state) => state === snapshot.state)) {
        rememberOutcome(null);
        retireReview(snapshot);

        return false;
      }
      if (next.state === "reviewing" && !review) {
        // A reload raced a decision that never reached Web.
        rememberOutcome(null);
        retireReview({ state: "enterCode" });
        if (flow) void readReview({ mode: "bound", flowToken: flow });

        return false;
      }
      if (next.state !== "reviewing") {
        setReview(null);
        setWrongAccount(false);
        setDecisionError(null);
      }
      publish(snapshot);

      return true;
    },
    onEnd(reason) {
      const current = observed.current;

      rememberOutcome(null);
      retireReview(
        reason === "outcome_expired" && current.hostId
          ? current
          : { state: "unavailable" },
      );
      if (reason === "session_ended" || reason === "authority_ended")
        router.refresh();
    },
  });

  function submitCode(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (code) void readReview({ mode: "manual", userCode: code });
  }

  async function decide(decision: Decision): Promise<void> {
    if (
      !review ||
      observed.current.state !== "reviewing" ||
      liveness !== "live"
    )
      return;
    if (Date.parse(review.expiresAt) <= Date.now()) {
      retireReview({ state: "expired" });

      return;
    }
    const controller = beginRequest(decision);

    if (!controller) return;
    setDecisionError(null);
    try {
      const {
        reviewId,
        reviewRevision,
        decisionNonce,
        displayDigest: expectedDisplayDigest,
      } = review;

      rememberOutcome(decision === "connect" ? reviewId : null);
      const response = await fetch("/api/me/host-authorization/decision", {
        method: "POST",
        headers,
        redirect: "error",
        signal: controller.signal,
        body: JSON.stringify({
          reviewId,
          reviewRevision,
          decisionNonce,
          expectedDisplayDigest,
          decision,
        }),
      });

      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        retireReview({ state: "unavailable" });
        router.refresh();

        return;
      }
      // A canonical event may have already confirmed this decision while the response was in flight.
      if (observed.current.state !== "reviewing") return;
      if (response.ok) {
        if (decision === "reject") retireReview({ state: "rejected" });
        else {
          newestRevision.current = BigInt(reviewRevision) + 1n;
          setReview(null);
          setWrongAccount(false);
          publish({ state: "approved" });
        }
      } else if ([404, 409, 410].includes(response.status)) {
        retireReview({ state: responseState(response.status) });
      } else
        setDecisionError(
          response.status === 429 ? "rateLimited" : "requestFailed",
        );
    } catch {
      if (!controller.signal.aborted && observed.current.state === "reviewing")
        setDecisionError("requestFailed");
    } finally {
      finishRequest(controller);
    }
  }

  const messages: Record<Status, string> = {
    loading: t("loading"),
    enterCode: t("enterCode"),
    reviewing: t("reviewing"),
    approved: t("approved"),
    connected: t("connected"),
    rejected: t("rejected"),
    cancelled: t("cancelled"),
    expired: t("expired"),
    policy_invalid: t("policyUnavailable"),
    disconnected: t("disconnected"),
    unavailable: t("unavailable"),
    rateLimited: t("rateLimited"),
    requestFailed: t("requestFailed"),
  };
  const statusMessage = messages[observation.state];
  const disabled = !ready || pending !== null;
  const decisionDisabled = disabled || liveness !== "live";

  return (
    <div className="mt-3 space-y-4">
      {!invalidCode && (
        <p
          ref={status}
          className="text-sm text-mute"
          role="status"
          tabIndex={-1}
        >
          {statusMessage}
        </p>
      )}
      {!review &&
        !watchId &&
        !observation.hostId &&
        observation.state !== "loading" && (
          <form autoComplete="off" className="space-y-2" onSubmit={submitCode}>
            <TextField
              required
              autoCapitalize="characters"
              autoComplete="off"
              disabled={disabled}
              errorMessage={invalidCode ? statusMessage : null}
              label={t("code")}
              maxLength={32}
              minLength={12}
              name="userCode"
              placeholder="XXXX-XXXX-XXXX"
              spellCheck={false}
              value={code}
              onChange={(next) => {
                setCode(next);
                setInvalidCode(false);
                if (observed.current.state !== "enterCode")
                  publish({ state: "enterCode" });
              }}
            />
            <Button
              isDisabled={disabled}
              isPending={pending === "review"}
              type="submit"
            >
              {t("continue")}
            </Button>
          </form>
        )}
      {review && (
        <div className="space-y-3 rounded-xl border border-line bg-paper p-4">
          <h2 ref={heading} className="font-semibold" tabIndex={-1}>
            {review.display.label}
          </h2>
          <p className="text-sm">{t("owner", { owner: review.owner })}</p>
          <dl className="space-y-2 text-sm">
            <div>
              <dt>{t("platform")}</dt>
              <dd>
                {review.display.platform} / {review.display.arch}
              </dd>
            </div>
            <div>
              <dt>{t("fingerprint")}</dt>
              <dd className="break-all font-mono">
                {review.display.keyFingerprint.match(/.{1,4}/gu)?.join(" ")}
              </dd>
            </div>
            <div>
              <dt>{t("code")}</dt>
              <dd className="text-lg font-semibold font-mono">
                {review.display.userCode}
              </dd>
            </div>
            <div>
              <dt>{t("expires")}</dt>
              <dd>
                <LocalTime iso={review.expiresAt} />
              </dd>
            </div>
          </dl>
          <p className="text-sm">{t("scope")}</p>
          {decisionError && (
            <p className="text-sm text-danger" role="alert">
              {messages[decisionError]}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              isDisabled={decisionDisabled}
              isPending={pending === "connect"}
              variant="primary"
              onClick={() => void decide("connect")}
            >
              {t("title")}
            </Button>
            <Button
              isDisabled={decisionDisabled}
              isPending={pending === "reject"}
              variant="danger-soft"
              onClick={() => void decide("reject")}
            >
              {t("cancel")}
            </Button>
            <Button
              aria-controls={disclosureId}
              aria-expanded={wrongAccount}
              isDisabled={disabled}
              variant="secondary"
              onClick={() => setWrongAccount((current) => !current)}
            >
              {t("wrongAccount")}
            </Button>
          </div>
          <p className="text-sm" hidden={!wrongAccount} id={disclosureId}>
            {t("wrongAccountHelp")}
          </p>
        </div>
      )}
      {wrongAccount && observation.state === "rejected" && (
        <form action={signOutAction}>
          <Button isDisabled={disabled} type="submit" variant="secondary">
            {t("signOut")}
          </Button>
        </form>
      )}
      {observation.hostId && (
        <p className="text-sm">{t("alreadyRegistered")}</p>
      )}
      {watchId &&
        (liveness === "reconnecting" || liveness === "disconnected") && (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm text-mute" role="status">
              {t(
                liveness === "reconnecting"
                  ? "reconnecting"
                  : "streamDisconnected",
              )}
            </p>
            <Button
              id={reconnectId}
              isDisabled={disabled}
              size="sm"
              onClick={reconnect}
            >
              {t("reconnect")}
            </Button>
          </div>
        )}
      <div className="flex flex-wrap items-center gap-4 text-sm">
        {observation.hostId && (
          <Link
            className={buttonRecipe({ variant: "primary" })}
            href={`/settings?host=${encodeURIComponent(observation.hostId)}#personal-execution-hosts`}
          >
            {t("offer")}
          </Link>
        )}
        <Link className="underline" href="/settings#personal-execution-hosts">
          {t("settings")}
        </Link>
      </div>
    </div>
  );
}
