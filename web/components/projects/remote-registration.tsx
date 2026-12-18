"use client";

import type {
  readRegistration,
  registrationHosts,
  reviewConsent,
} from "@/lib/project-registration-intent";

import {
  ArrowPathIcon,
  CheckIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import {
  projectSlugCandidate,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_SLUG_MAX_LENGTH,
} from "@/lib/project-slug";
import {
  isRegistrationReason,
  registrationRefusals,
} from "@/lib/registration-refusal";
import { requestUuid } from "@/lib/scratch-runs/dialog";
import {
  deriveTaskKey,
  TASK_KEY_MAX_LENGTH,
  TASK_KEY_REGEX,
} from "@/lib/social/task-key";

type Intent = Awaited<ReturnType<typeof readRegistration>>;
type Consent = Awaited<ReturnType<typeof reviewConsent>>;
export type RemoteOptions = {
  hosts: Awaited<ReturnType<typeof registrationHosts>>;
  intent?: Intent;
};
const base = "/api/projects/registrations";
const stack = "flex min-w-0 flex-col gap-3.5 break-words text-sm text-ink";
const card =
  stack + " mx-auto max-w-lg rounded-xl border border-line bg-paper p-6";
const link = "font-medium text-ink underline underline-offset-4";
const note = "text-[13px] leading-relaxed text-mute";
const RECONNECT_DEBOUNCE_MS = 1500;

function refusalMessage(reason: unknown) {
  return isRegistrationReason(reason)
    ? registrationRefusals[reason].message
    : "unavailable";
}

function useRegistrationRequest() {
  const t = useTranslations("projects.remote");
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  function send(
    url: string,
    body?: object,
    options?: {
      onError?: (reason: unknown, status: number) => void;
      onSuccess?: () => void;
    },
  ) {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setError("");
    setErrorReason(null);
    start(async () => {
      try {
        const res = await fetch(url, {
          method: body !== undefined ? "POST" : "DELETE",
          ...(body !== undefined
            ? {
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
              }
            : {}),
          cache: "no-store",
        });
        const data: unknown = res.headers
          .get("content-type")
          ?.includes("application/json")
          ? await res.json().catch((cause: unknown) => {
              if (cause instanceof SyntaxError) return null;
              throw cause;
            })
          : null;

        if (!res.ok) {
          const reason =
            data && typeof data === "object" && "reason" in data
              ? data.reason
              : undefined;

          setErrorReason(typeof reason === "string" ? reason : null);
          setError(t(refusalMessage(reason)));
          options?.onError?.(reason, res.status);
          if (res.status === 409) router.refresh();

          return;
        }
        options?.onSuccess?.();
        if (url === base) {
          if (
            !data ||
            typeof data !== "object" ||
            !("intentId" in data) ||
            typeof data.intentId !== "string"
          ) {
            setError(t("lost"));

            return;
          }
          router.replace(
            "/projects/new?registration=" + encodeURIComponent(data.intentId),
          );
        } else router.refresh();
      } catch {
        setError(t("lost"));
      } finally {
        inFlightRef.current = false;
      }
    });
  }

  return {
    pending,
    send,
    errorReason,
    error: error ? (
      <p className="text-danger" role="alert">
        {error}
      </p>
    ) : null,
    refresh: () => start(() => router.refresh()),
  };
}

export function OwnerConsent({ review }: { review: Consent }) {
  const t = useTranslations("projects.remote");
  const { send, pending, error } = useRegistrationRequest();
  const [confirmingRevoke, setConfirmingRevoke] = useState(false);
  const revokeTitleId = useId();

  if (!("intentId" in review)) {
    const copy = {
      expired: "consentExpired",
      committed: "consentCommitted",
      cancelled: "cancelled",
      revoked: "revoked",
      declined: "declined",
    } as const;

    return (
      <section className={card}>
        <h1 className="text-xl font-semibold">{t("consentTitle")}</h1>
        <p role="status">{t(copy[review.decision])}</p>
        <Link className={link} href="/">
          {t("backHome")}
        </Link>
      </section>
    );
  }
  const { intentId, locatorDigest, consentEpoch, previewRevision } = review;
  const actor = review.actorName?.trim()
    ? `${review.actorName} (${review.actorEmail})`
    : review.actorEmail;

  function decide(decision: "grant" | "revoke") {
    send(
      base + "/" + encodeURIComponent(intentId) + "/consent",
      {
        intentId,
        locatorDigest,
        previewRevision,
        consentEpoch,
        decision,
      },
      {
        onSuccess: () => setConfirmingRevoke(false),
        onError: () => setConfirmingRevoke(false),
      },
    );
  }

  return (
    <section aria-busy={pending} className={card}>
      <h1 className="text-xl font-semibold">{t("consentTitle")}</h1>
      <p>{t("scope", { actor })}</p>
      <code className="break-all">{review.locator}</code>
      <p>
        {t("host")} · <strong>{review.hostLabel}</strong>
      </p>
      <p className={note}>
        <code>{review.hostId}</code>
        <br />
        {t("store")} · <code>{review.storeId}</code>
        <br />
        {t("revision", { revision: previewRevision })}
      </p>
      <p className={note}>
        {t("expires")} <LocalTime iso={review.expiresAt} />
      </p>
      {error}
      {review.decision === "pending" ? (
        <Button
          disabled={pending}
          variant="primary"
          onPress={() => decide("grant")}
        >
          {t("grant")}
        </Button>
      ) : (
        <p role="status">
          {review.decision === "granted" ? t("granted") : t("revoked")}
        </p>
      )}
      {review.decision === "pending" ? (
        <Button
          disabled={pending}
          variant="danger-soft"
          onPress={() => decide("revoke")}
        >
          <XMarkIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t("decline")}
        </Button>
      ) : review.decision === "granted" ? (
        <Button
          disabled={pending}
          variant="danger-soft"
          onPress={() => setConfirmingRevoke(true)}
        >
          <TrashIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t("revoke")}
        </Button>
      ) : null}
      {confirmingRevoke ? (
        <ConfirmDialog
          body={t("revokeConfirmBody")}
          busy={pending}
          cancelLabel={t("keepAction")}
          testId="remote-consent-revoke-confirm"
          title={t("revokeConfirmTitle")}
          titleId={revokeTitleId}
          onClose={() => setConfirmingRevoke(false)}
        >
          <div className="flex justify-end gap-2">
            <Button
              disabled={pending}
              size="sm"
              type="button"
              variant="secondary"
              onPress={() => setConfirmingRevoke(false)}
            >
              {t("keepAction")}
            </Button>
            <Button
              disabled={pending}
              size="sm"
              type="button"
              variant="danger-soft"
              onPress={() => decide("revoke")}
            >
              <TrashIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {t("revoke")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

function StartInspection({ hosts }: Pick<RemoteOptions, "hosts">) {
  const t = useTranslations("projects.remote");
  const { send, pending, error } = useRegistrationRequest();
  const [hostId, setHostId] = useState("");
  const [locator, setLocator] = useState("");
  const reservation = useRef<{
    hostId: string;
    locator: string;
    idempotencyKey: string;
  } | null>(null);

  function inspect() {
    if (pending || !hostId || !locator.trim()) return;
    if (
      reservation.current?.hostId !== hostId ||
      reservation.current.locator !== locator
    )
      reservation.current = {
        hostId,
        locator,
        idempotencyKey: requestUuid(),
      };
    send(base, reservation.current, {
      onError: (reason) => {
        if (
          reason === "registration_intent_expired" ||
          reason === "idempotency_payload_mismatch"
        ) {
          reservation.current = null;
        }
      },
    });
  }
  if (!hosts.length)
    return (
      <p className={note} role="status">
        {t("empty")}
      </p>
    );

  return (
    <form
      aria-busy={pending}
      className={stack}
      onSubmit={(event) => {
        event.preventDefault();
        inspect();
      }}
    >
      <SelectField
        required
        disabled={pending}
        label={t("host")}
        options={hosts.map((h) => ({
          value: h.id,
          label:
            h.label +
            (hosts.some((other) => other.id !== h.id && other.label === h.label)
              ? " · " + h.id
              : "") +
            (h.personal ? " · " + t("personal") : "") +
            (!h.available ? " · " + t("offline") : ""),
          disabled: !h.available && !h.personal,
        }))}
        placeholder={t("choose")}
        value={hostId}
        onChange={setHostId}
      />
      {hostId ? <code className={note}>{hostId}</code> : null}
      <TextField
        required
        autoComplete="off"
        disabled={pending}
        label={t("source")}
        placeholder="git@example.com:team/repo.git"
        spellCheck={false}
        value={locator}
        onChange={setLocator}
      />
      <p className={note}>{t("inspectHint")}</p>
      {error}
      <Button
        disabled={pending || !hostId || !locator.trim()}
        type="submit"
        variant="primary"
      >
        {t("inspect")}
      </Button>
    </form>
  );
}

function PreviewForm({ view }: { view: Intent }) {
  const t = useTranslations("projects.remote");
  const { send, pending, error, errorReason } = useRegistrationRequest();
  const [decision, setDecision] = useState("");
  const [name, setName] = useState("");
  const [key, setKey] = useState<string>();
  const [keyTouched, setKeyTouched] = useState(false);
  const preview = view.preview;

  if (!preview) return null;
  const importing = decision === "import";
  const selected = importing ? (view.manifestName ?? "") : name.trim();
  const slug = projectSlugCandidate(selected);
  const slugTooLong = slug.length > PROJECT_SLUG_MAX_LENGTH;
  const slugMissing = Boolean(selected) && !slug;
  const slugInvalid = slugMissing || slugTooLong;
  const slugErrorMessage = slugMissing
    ? t("invalidSlugChars")
    : slugTooLong
      ? t("invalidSlugLength", { max: PROJECT_SLUG_MAX_LENGTH })
      : null;
  const taskKey = key ?? (slug ? deriveTaskKey(selected, slug) : "");
  const taskKeyErrorMessage =
    taskKey && !TASK_KEY_REGEX.test(taskKey)
      ? t("invalidKey")
      : keyTouched && !taskKey
        ? t("invalidKey")
        : null;
  const valid =
    Boolean(decision) &&
    Boolean(slug) &&
    !slugTooLong &&
    TASK_KEY_REGEX.test(taskKey);
  const showImportFallback =
    importing && (slugInvalid || errorReason === "non_run_operation_conflict");

  function switchToDefaults() {
    setDecision("defaults");
    setName((current) => current || view.manifestName || "");
    setKey(undefined);
    setKeyTouched(false);
  }

  return (
    <form
      aria-busy={pending}
      className={stack}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !pending)
          send("/api/projects", {
            mode: "remote",
            intentId: view.intentId,
            previewRevision: view.previewRevision,
            previewDigest: preview.previewDigest,
            slug,
            taskKey,
            manifestDecision: decision,
            ...(!importing ? { name: selected } : {}),
          });
      }}
    >
      <code className="break-all">
        {preview.ref}
        <br />
        {preview.commit}
      </code>
      <SelectField
        disabled={pending}
        label={t("manifest")}
        options={[
          ...(view.manifestName
            ? [
                {
                  value: "import",
                  label: t("import", { name: view.manifestName }),
                },
              ]
            : []),
          { value: "defaults", label: t("defaults") },
        ]}
        placeholder={t("choose")}
        value={decision}
        onChange={(next) => {
          setDecision(next);
          setKey(undefined);
          setKeyTouched(false);
        }}
      />
      {decision === "defaults" ? (
        <TextField
          required
          disabled={pending}
          errorMessage={slugErrorMessage}
          label={t("name")}
          maxLength={PROJECT_NAME_MAX_LENGTH}
          value={name}
          onChange={setName}
        />
      ) : null}
      {decision ? (
        <>
          <p className={note}>
            {t("slug")} · <code>{slug || "—"}</code>
          </p>
          {importing && slugErrorMessage ? (
            <p className="text-[12.5px] text-danger" role="alert">
              {slugErrorMessage}
            </p>
          ) : null}
          {showImportFallback ? (
            <div className="flex flex-col gap-2 rounded-lg border border-line bg-ivory p-3">
              <p className={note}>{t("importSlugHint")}</p>
              <Button
                className="self-start"
                disabled={pending}
                size="sm"
                type="button"
                variant="secondary"
                onPress={switchToDefaults}
              >
                {t("switchToDefaults")}
              </Button>
            </div>
          ) : null}
          <TextField
            required
            disabled={pending}
            errorMessage={taskKeyErrorMessage}
            label={t("taskKey")}
            maxLength={TASK_KEY_MAX_LENGTH}
            value={taskKey}
            onChange={(v) => {
              const normalized = v.toUpperCase().replace(/[^A-Z0-9]/g, "");

              setKeyTouched(true);
              setKey(normalized);
            }}
          />
        </>
      ) : null}
      {error}
      <Button disabled={!valid || pending} type="submit" variant="primary">
        {t("confirm")}
      </Button>
    </form>
  );
}

const noopSubscribe = () => () => {};
const getWindowOrigin = () => window.location.origin;
const getServerOrigin = () => "";

function ConsentLink({ id }: { id: string }) {
  const t = useTranslations("projects.remote");
  const path = "/projects/new/consent/" + encodeURIComponent(id);
  const origin = useSyncExternalStore(
    noopSubscribe,
    getWindowOrigin,
    getServerOrigin,
  );
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  const displayUrl = origin ? new URL(path, origin).href : path;

  return (
    <>
      <p>{t("share")}</p>
      <Link className={link + " break-all"} href={path} prefetch={false}>
        {displayUrl}
      </Link>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          onPress={async () => {
            setFailed(false);
            try {
              const fullUrl = new URL(path, window.location.origin).href;

              await navigator.clipboard.writeText(fullUrl);
              setCopied(true);
            } catch {
              setCopied(false);
              setFailed(true);
            }
          }}
        >
          {copied ? (
            <CheckIcon
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-good"
            />
          ) : null}
          {copied ? t("copied") : t("copy")}
        </Button>
        {copied ? (
          <span className="sr-only" role="status">
            {t("copied")}
          </span>
        ) : null}
      </div>
      {failed ? (
        <p className="text-danger" role="alert">
          {t("manualCopy")}
        </p>
      ) : null}
    </>
  );
}

function useRegistrationWatch(
  intent: Intent | undefined,
  reconnectNonce: number,
) {
  const router = useRouter();
  const [disconnectedKey, setDisconnectedKey] = useState<string | null>(null);
  const id = intent?.intentId;
  const state = intent?.state;
  const revision = intent?.previewRevision;
  const watching = state === "pending_consent" || state === "inspecting";
  const watchKey =
    id && watching
      ? `${id}:${state}:${revision ?? ""}:${reconnectNonce}`
      : null;

  useEffect(() => {
    if (!id || !watching || !watchKey) return;
    let rotating = false;
    let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDisconnectTimer = () => {
      if (disconnectTimer !== null) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }
    };
    const stream = new EventSource(
      `${base}/${encodeURIComponent(id)}/stream?state=${state}&revision=${revision}`,
    );

    stream.onopen = () => {
      rotating = false;
      clearDisconnectTimer();
      setDisconnectedKey((current) => (current === watchKey ? null : current));
    };
    stream.addEventListener("rotate", () => {
      rotating = true;
      clearDisconnectTimer();
    });
    stream.onerror = () => {
      clearDisconnectTimer();
      if (stream.readyState === EventSource.CLOSED) {
        setDisconnectedKey(watchKey);

        return;
      }
      if (rotating) {
        disconnectTimer = setTimeout(() => {
          setDisconnectedKey(watchKey);
        }, RECONNECT_DEBOUNCE_MS);

        return;
      }
      disconnectTimer = setTimeout(() => {
        setDisconnectedKey(watchKey);
      }, RECONNECT_DEBOUNCE_MS);
    };
    stream.onmessage = () => {
      clearDisconnectTimer();
      stream.close();
      router.refresh();
    };

    return () => {
      clearDisconnectTimer();
      stream.close();
    };
  }, [id, state, revision, watching, watchKey, router]);

  return watchKey !== null && disconnectedKey === watchKey;
}

export function RemoteRegistration({ hosts, intent }: RemoteOptions) {
  const t = useTranslations("projects.remote");
  const { pending, send, error, refresh } = useRegistrationRequest();
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const cancelTitleId = useId();
  const disconnected = useRegistrationWatch(intent, reconnectNonce);
  const lastState = useRef(intent?.state);
  const status = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const changed = lastState.current !== intent?.state;

    lastState.current = intent?.state;
    if (changed && document.activeElement === document.body)
      status.current?.focus();
  }, [intent?.state]);
  const state = intent?.state;
  const statusMessage = (() => {
    if (!intent) return "";
    switch (intent.state) {
      case "pending_consent":
        return t("waitingConsent");
      case "inspecting":
        return t("inspecting");
      case "reviewed":
        return t("verified");
      case "failed":
        return t("failed") + " " + t(refusalMessage(intent.errorReason));
      case "committed":
        return t("created");
      case "expired":
        return t("expired");
      case "cancelled":
        return t("cancelled");
    }
  })();
  const region = (
    <p
      ref={status}
      aria-atomic="true"
      className={statusMessage ? undefined : "sr-only"}
      role="status"
      tabIndex={-1}
    >
      {statusMessage}
    </p>
  );

  if (!intent)
    return (
      <>
        {region}
        <StartInspection hosts={hosts} />
      </>
    );
  const { hostId, intentId } = intent;
  const url = base + "/" + encodeURIComponent(intentId);
  const host = hosts.find((h) => h.id === hostId);
  const terminal =
    state === "committed" || state === "expired" || state === "cancelled";

  function handleRefreshAndReconnect() {
    setReconnectNonce((n) => n + 1);
    refresh();
  }

  return (
    <>
      {region}
      <section aria-busy={pending} className={stack}>
        <p>
          {t("host")} · <strong>{host?.label}</strong>{" "}
          <code className={note}>{hostId}</code>
        </p>
        {disconnected ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-attention/40 bg-attention-soft px-3 py-2 text-[12.5px] text-ink"
            role="alert"
          >
            <span>{t("disconnected")}</span>
            <Button
              disabled={pending}
              size="sm"
              type="button"
              variant="secondary"
              onPress={handleRefreshAndReconnect}
            >
              <ArrowPathIcon
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0"
              />
              {t("reconnect")}
            </Button>
          </div>
        ) : null}
        {state === "pending_consent" ? <ConsentLink id={intentId} /> : null}
        {state === "reviewed" ? (
          <PreviewForm key={intent.previewRevision} view={intent} />
        ) : null}
        {state === "failed" || state === "reviewed" ? (
          <Button
            disabled={pending}
            onPress={() =>
              send(url + "/retry", { previewRevision: intent.previewRevision })
            }
          >
            {t("retry")}
          </Button>
        ) : null}
        {state === "committed" &&
        "projectSlug" in intent &&
        intent.projectSlug ? (
          <>
            <Link className={link} href={"/projects/" + intent.projectSlug}>
              {t("openProject", { slug: intent.projectSlug })}
            </Link>
            <p role="status">
              {intent.binding === "applied" ? t("applied") : t("pending")}
            </p>
            {intent.consentRequired && intent.binding !== "applied" ? (
              <>
                <p className={note}>{t("offer")}</p>
                <Link
                  className={link}
                  href={"/projects/" + intent.projectSlug + "?tab=members"}
                >
                  {t("members")}
                </Link>
              </>
            ) : null}
            <Link
              className={link}
              href={"/projects/" + intent.projectSlug + "?tab=settings"}
            >
              {t("settings")}
            </Link>
          </>
        ) : null}
        {error}
        {!terminal ? (
          <p className={note}>
            {t("expires")} <LocalTime iso={intent.expiresAt} />
          </p>
        ) : null}
        {!terminal || state === "committed" ? (
          <Button disabled={pending} onPress={handleRefreshAndReconnect}>
            {t("refresh")}
          </Button>
        ) : null}
        {!terminal ? (
          <Button
            disabled={pending}
            variant="danger-soft"
            onPress={() => setConfirmingCancel(true)}
          >
            <TrashIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t("cancel")}
          </Button>
        ) : (
          <Link className={link} href="/projects/new">
            {t("again")}
          </Link>
        )}
        {confirmingCancel ? (
          <ConfirmDialog
            body={t("cancelConfirmBody")}
            busy={pending}
            cancelLabel={t("keepAction")}
            testId="remote-registration-cancel-confirm"
            title={t("cancelConfirmTitle")}
            titleId={cancelTitleId}
            onClose={() => setConfirmingCancel(false)}
          >
            <div className="flex justify-end gap-2">
              <Button
                disabled={pending}
                size="sm"
                type="button"
                variant="secondary"
                onPress={() => setConfirmingCancel(false)}
              >
                {t("keepAction")}
              </Button>
              <Button
                disabled={pending}
                size="sm"
                type="button"
                variant="danger-soft"
                onPress={() =>
                  send(url, undefined, {
                    onSuccess: () => setConfirmingCancel(false),
                    onError: () => setConfirmingCancel(false),
                  })
                }
              >
                <TrashIcon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                />
                {t("cancel")}
              </Button>
            </div>
          </ConfirmDialog>
        ) : null}
      </section>
    </>
  );
}
