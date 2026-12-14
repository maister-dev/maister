"use client";

import type { FormEvent, ReactElement } from "react";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";

type Review = {
  reviewId: string;
  reviewRevision: number;
  decisionNonce: string;
  displayDigest: string;
  expiresAt: string;
  display: {
    label: string;
    platform: string;
    arch: string;
    keyFingerprint: string;
    userCode: string;
  };
};

type Observation = { state: string; hostId?: string };
type Action = Readonly<
  { mode: "bound"; flowToken: string } | { mode: "manual"; userCode: string }
>;
const headers = {
  "content-type": "application/json",
  "x-maister-host-auth": "1",
};

export function ConnectComputerForm({
  flow,
  signOutAction,
}: {
  flow: string | null;
  signOutAction: () => Promise<void>;
}): ReactElement {
  const t = useTranslations("connectComputer");
  const [review, setReview] = useState<Review | null>(null);
  const [status, setStatus] = useState<Observation>({ state: "enterCode" });
  const [busy, setBusy] = useState(false);
  const [wrongAccount, setWrongAccount] = useState(false);
  const bound = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  async function readReview(input: Action): Promise<void> {
    request.current?.abort();
    const abort = new AbortController();

    request.current = abort;
    setBusy(true);
    try {
      const response = await fetch("/api/me/host-authorization/review", {
        method: "POST",
        headers,
        body: JSON.stringify(input),
        redirect: "error",
        signal: abort.signal,
      });

      if (!response.ok) {
        setStatus({
          state:
            response.status === 429
              ? "rateLimited"
              : response.status === 410
                ? "expired"
                : "unavailable",
        });

        return;
      }
      const result: Review = await response.json();

      if (abort.signal.aborted) return;
      setReview(result);
      setStatus({ state: "reviewing" });
    } catch {
      if (!abort.signal.aborted) setStatus({ state: "disconnected" });
    } finally {
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    if (!flow || bound.current === flow) return;
    bound.current = flow;
    void readReview({ mode: "bound", flowToken: flow });
  }, [flow]);

  useEffect(() => {
    function clearOnRestore(event: PageTransitionEvent): void {
      if (!event.persisted) return;
      request.current?.abort();
      setReview(null);
      setBusy(false);
      setStatus({ state: "unavailable" });
    }
    window.addEventListener("pageshow", clearOnRestore);

    return () => {
      window.removeEventListener("pageshow", clearOnRestore);
    };
  }, []);

  useEffect(() => {
    if (!review) return;
    heading.current?.focus();
    const source = new EventSource(
      `/api/me/host-authorization/stream?review=${encodeURIComponent(review.reviewId)}`,
    );

    source.addEventListener(
      "hostAuthorizationState",
      (event: MessageEvent<string>) => {
        try {
          const next: Observation = JSON.parse(event.data);

          setStatus(next);
        } catch {
          source.close();
          setStatus({ state: "disconnected" });
        }
      },
    );
    source.addEventListener("hostAuthorizationAccessEnded", () => {
      source.close();
      setReview(null);
      setStatus({ state: "unavailable" });
    });
    source.onerror = () => {
      setStatus((current) =>
        current.state === "reviewing" || current.state === "approved"
          ? { state: "disconnected" }
          : current,
      );
    };

    return () => source.close();
  }, [review]);

  async function submitCode(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const userCode = new FormData(form).get("userCode");

    form.reset();
    if (typeof userCode === "string")
      await readReview({ mode: "manual", userCode });
  }

  async function decide(decision: "connect" | "reject"): Promise<void> {
    if (!review || busy || status.state !== "reviewing") return;
    setBusy(true);
    try {
      const {
        reviewId,
        reviewRevision,
        decisionNonce,
        displayDigest: expectedDisplayDigest,
      } = review;
      const response = await fetch("/api/me/host-authorization/decision", {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify({
          reviewId,
          reviewRevision,
          decisionNonce,
          expectedDisplayDigest,
          decision,
        }),
      });

      if (response.ok)
        setStatus({ state: decision === "connect" ? "approved" : "rejected" });
      else {
        if ([403, 404, 409, 410].includes(response.status)) setReview(null);
        setStatus({
          state: response.status === 410 ? "expired" : "unavailable",
        });
      }
    } catch {
      setStatus({ state: "disconnected" });
    } finally {
      setBusy(false);
    }
  }

  const messages = {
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
    already_registered: t("alreadyRegistered"),
    rateLimited: t("rateLimited"),
  };
  const currentMessage =
    messages[status.state as keyof typeof messages] ?? t("unavailable");

  return (
    <div className="mt-3 space-y-4">
      <p aria-live="polite" className="text-sm text-mute" role="status">
        {currentMessage}
      </p>
      {!review && (
        <form
          autoComplete="off"
          className="space-y-2"
          onSubmit={(event) => void submitCode(event)}
        >
          <label
            className="block text-sm font-semibold"
            htmlFor="host-authorization-code"
          >
            {t("code")}
          </label>
          <input
            required
            autoCapitalize="characters"
            autoComplete="off"
            className="block w-full rounded-md border border-line bg-paper px-3 py-2 font-mono"
            id="host-authorization-code"
            maxLength={32}
            minLength={12}
            name="userCode"
            spellCheck={false}
          />
          <Button isDisabled={busy} type="submit">
            {t("continue")}
          </Button>
        </form>
      )}
      {review && status.state === "reviewing" && (
        <div className="space-y-3 rounded-xl border border-line bg-paper p-4">
          <h2 ref={heading} className="font-semibold" tabIndex={-1}>
            {review.display.label}
          </h2>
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
          <div className="flex flex-wrap gap-2">
            <Button
              isDisabled={busy}
              variant="primary"
              onClick={() => void decide("connect")}
            >
              {t("title")}
            </Button>
            <Button
              isDisabled={busy}
              variant="secondary"
              onClick={() => void decide("reject")}
            >
              {t("cancel")}
            </Button>
            <Button variant="secondary" onClick={() => setWrongAccount(true)}>
              {t("wrongAccount")}
            </Button>
          </div>
          {wrongAccount && (
            <form action={signOutAction}>
              <p className="mb-2 text-sm">{t("wrongAccountHelp")}</p>
              <Button type="submit" variant="secondary">
                {t("signOut")}
              </Button>
            </form>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-4 text-sm">
        {status.hostId && (
          <Link
            className="underline"
            href={`/settings?host=${encodeURIComponent(status.hostId)}#personal-execution-hosts`}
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
