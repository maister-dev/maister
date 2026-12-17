"use client";

import type {
  readRegistration,
  registrationHosts,
  reviewConsent,
} from "@/lib/project-registration-intent";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useRef, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { projectSlugCandidate } from "@/lib/project-slug";
import { deriveTaskKey, TASK_KEY_REGEX } from "@/lib/social/task-key";

type Intent = Awaited<ReturnType<typeof readRegistration>>;
type Consent = Awaited<ReturnType<typeof reviewConsent>>;
export type RemoteOptions = {
  hosts: Awaited<ReturnType<typeof registrationHosts>>;
  intent?: Intent;
};
const base = "/api/projects/registrations";
const stack = "flex min-w-0 flex-col gap-3.5 break-words text-sm text-ink";
const link = "font-medium text-ink underline underline-offset-4";
const note = "text-[13px] leading-relaxed text-mute";

function useRegistrationRequest() {
  const t = useTranslations("projects.remote");
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  function send(url: string, body?: object) {
    setError("");
    start(async () => {
      try {
        const res = await fetch(url, {
          method: body ? "POST" : "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          cache: "no-store",
        });
        const data: { intentId?: string; reason?: string } = await res.json();
        if (!res.ok) {
          const reason = data.reason;
          setError(
            reason === "non_run_operation_conflict"
              ? t("collision")
              : reason === "project_operation_busy"
                ? t("busy")
                : reason === "source_locator_unapproved"
                  ? t("badSource")
                  : reason === "registration_preview_stale"
                    ? t("stale")
                    : t("unavailable"),
          );
          if (res.status === 409) router.refresh();
          return;
        }
        if (url === base && data.intentId)
          router.replace(
            "/projects/new?registration=" + encodeURIComponent(data.intentId),
          );
        else router.refresh();
      } catch {
        setError(t("lost"));
      }
    });
  }
  return {
    pending,
    send,
    error: error ? (
      <p role="alert" className="text-danger">
        {error}
      </p>
    ) : null,
    refresh: () => start(() => router.refresh()),
  };
}

export function OwnerConsent({ review }: { review: Consent }) {
  const t = useTranslations("projects.remote");
  const { send, pending, error } = useRegistrationRequest();
  const { intentId, locatorDigest, consentEpoch, previewRevision } = review;
  function decide(decision: "grant" | "revoke") {
    send(base + "/" + encodeURIComponent(intentId) + "/consent", {
      intentId,
      locatorDigest,
      previewRevision,
      consentEpoch,
      decision,
    });
  }
  return (
    <section
      aria-busy={pending}
      className={
        stack + " mx-auto max-w-lg rounded-xl border border-line bg-paper p-6"
      }
    >
      <h1 className="text-xl font-semibold">{t("consentTitle")}</h1>
      <p>{t("scope", { actor: review.actorId })}</p>
      <code className="break-all">{review.locator}</code>
      <p>
        {t("host")} · <code>{review.hostId}</code>
      </p>
      <p className={note}>{t("expires", { time: review.expiresAt })}</p>
      {error}
      {review.decision === "pending" ? (
        <Button
          variant="primary"
          disabled={pending}
          onPress={() => decide("grant")}
        >
          {t("grant")}
        </Button>
      ) : (
        <p role="status">
          {review.decision === "granted" ? t("granted") : t("revoked")}
        </p>
      )}
      {review.decision !== "revoked" ? (
        <Button disabled={pending} onPress={() => decide("revoke")}>
          {t("revoke")}
        </Button>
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
    if (
      reservation.current?.hostId !== hostId ||
      reservation.current.locator !== locator
    )
      reservation.current = {
        hostId,
        locator,
        idempotencyKey: crypto.randomUUID(),
      };
    send(base, reservation.current);
  }
  if (!hosts.length)
    return (
      <p role="status" className={note}>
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
        label={t("host")}
        value={hostId}
        onChange={setHostId}
        placeholder={t("choose")}
        options={hosts.map((h) => ({
          value: h.id,
          label:
            h.label +
            " · " +
            h.id +
            (h.personal ? " · " + t("personal") : "") +
            (!h.available ? " · " + t("offline") : ""),
          disabled: !h.available && !h.personal,
        }))}
      />
      <TextField
        autoComplete="off"
        spellCheck={false}
        label={t("source")}
        value={locator}
        onChange={setLocator}
        placeholder="git@example.com:team/repo.git"
      />
      <p className={note}>{t("inspectHint")}</p>
      {error}
      <Button
        type="submit"
        variant="primary"
        disabled={pending || !hostId || !locator.trim()}
      >
        {t("inspect")}
      </Button>
    </form>
  );
}

function PreviewForm({ view }: { view: Intent }) {
  const t = useTranslations("projects.remote");
  const { send, pending, error } = useRegistrationRequest();
  const [decision, setDecision] = useState("");
  const [name, setName] = useState("");
  const [key, setKey] = useState<string>();
  const preview = view.preview;
  if (!preview) return null;
  const importing = decision === "import";
  const selected = importing ? (view.manifestName ?? "") : name.trim();
  const slug = projectSlugCandidate(selected);
  const taskKey = key ?? (slug ? deriveTaskKey(selected, slug) : "");
  const valid =
    decision && slug && slug.length <= 64 && TASK_KEY_REGEX.test(taskKey);
  return (
    <form
      className={stack}
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid)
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
      <p>{t("verified")}</p>
      <code className="break-all">
        {preview.ref}
        <br />
        {preview.commit}
      </code>
      <SelectField
        label={t("manifest")}
        value={decision}
        placeholder={t("choose")}
        onChange={setDecision}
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
      />
      {decision === "defaults" ? (
        <TextField
          label={t("name")}
          value={name}
          onChange={setName}
          maxLength={200}
          required
        />
      ) : null}
      {decision ? (
        <>
          <p className={note}>
            {t("slug")} · <code>{slug || "—"}</code>
          </p>
          <TextField
            label={t("taskKey")}
            value={taskKey}
            onChange={(v) => setKey(v.toUpperCase())}
            maxLength={10}
            required
            errorMessage={
              taskKey && !TASK_KEY_REGEX.test(taskKey) ? t("invalidKey") : null
            }
          />
        </>
      ) : null}
      {error}
      <Button variant="primary" type="submit" disabled={!valid || pending}>
        {t("confirm")}
      </Button>
    </form>
  );
}

function ConsentLink({ id }: { id: string }) {
  const t = useTranslations("projects.remote");
  const path = "/projects/new/consent/" + encodeURIComponent(id);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <p>{t("share")}</p>
      <Link className={link + " break-all"} href={path} prefetch={false}>
        {path}
      </Link>
      <Button
        onPress={async () => {
          try {
            await navigator.clipboard.writeText(
              new URL(path, window.location.origin).href,
            );
            setCopied(true);
          } catch {
            setFailed(true);
          }
        }}
      >
        {copied ? t("copied") : t("copy")}
      </Button>
      {failed ? <p role="alert">{t("manualCopy")}</p> : null}
    </>
  );
}

export function RemoteRegistration({ hosts, intent }: RemoteOptions) {
  const t = useTranslations("projects.remote");
  const { pending, send, error, refresh } = useRegistrationRequest();
  const lastState = useRef(intent?.state);
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const changed = lastState.current !== intent?.state;
    lastState.current = intent?.state;
    if (changed && document.activeElement === document.body) status.current?.focus();
  }, [intent?.state]);
  if (!intent) return <StartInspection hosts={hosts} />;
  const { state, hostId, intentId } = intent;
  const url = base + "/" + encodeURIComponent(intentId);
  const host = hosts.find((h) => h.id === hostId);
  const terminal =
    state === "committed" || state === "expired" || state === "cancelled";
  return (
    <section className={stack} aria-busy={pending}>
      <p>
        {t("host")} · {host?.label} <code>{hostId}</code>
      </p>
      {state === "pending_consent" ? <ConsentLink id={intentId} /> : null}
      {state === "inspecting" ? <p role="status" ref={status} tabIndex={-1}>{t("inspecting")}</p> : null}
      {state === "reviewed" ? (
        <PreviewForm key={intent.previewRevision} view={intent} />
      ) : null}
      {state === "failed" || state === "reviewed" ? (
        <>
          {state === "failed" ? (
            <p role="alert" ref={status} tabIndex={-1}>
              {t("failed")} <code>{intent.errorReason}</code>
            </p>
          ) : null}
          <Button
            disabled={pending}
            onPress={() =>
              send(url + "/retry", { previewRevision: intent.previewRevision })
            }
          >
            {t("retry")}
          </Button>
        </>
      ) : null}
      {state === "committed" && "projectSlug" in intent ? (
        <>
          <p role="status" ref={status} tabIndex={-1}>
            {t("created")} <code>{intent.committedProjectId}</code>
          </p>
          <p role="status">{intent.binding === "applied" ? t("applied") : t("pending")}</p>
          {intent.consentRequired && intent.binding !== "applied" ? (
            <>
              <p className={note}>{t("offer")}</p>
              <Link
                href={"/projects/" + intent.projectSlug + "?tab=members"}
                className={link}
              >
                {t("members")}
              </Link>
            </>
          ) : null}
          <Link
            href={"/projects/" + intent.projectSlug + "?tab=settings"}
            className={link}
          >
            {t("settings")}
          </Link>
        </>
      ) : null}
      {state === "expired" || state === "cancelled" ? (
        <p role="status" ref={status} tabIndex={-1}>
          {state === "expired" ? t("expired") : t("cancelled")}
        </p>
      ) : null}
      {error}
      {!terminal ? (
        <p className={note}>{t("expires", { time: intent.expiresAt })}</p>
      ) : null}
      {!terminal || state === "committed" ? (
        <Button disabled={pending} onPress={refresh}>
          {t("refresh")}
        </Button>
      ) : null}
      {!terminal ? (
        <Button disabled={pending} onPress={() => send(url)}>
          {t("cancel")}
        </Button>
      ) : (
        <Link className={link} href="/projects/new">
          {t("again")}
        </Link>
      )}
    </section>
  );
}
