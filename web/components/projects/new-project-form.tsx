"use client";

import type { ReactElement } from "react";

import { ArrowRightIcon } from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";

import { RemoteRegistration, type RemoteOptions } from "./remote-registration";
import { Tabs } from "@/components/navigation/tabs";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { deriveRepoNameSafe } from "@/lib/repo-name";
import { deriveTaskKey, TASK_KEY_REGEX } from "@/lib/social/task-key";

type ErrorCode =
  "CONFLICT" | "CONFIG" | "FLOW_INSTALL" | "UNAUTHORIZED" | "PRECONDITION";

const ERROR_KEY: Record<ErrorCode, string> = {
  CONFLICT: "errorConflict",
  CONFIG: "errorConfig",
  FLOW_INSTALL: "errorInstall",
  UNAUTHORIZED: "errorForbidden",
  PRECONDITION: "errorClone",
};

// ADR-093: a clone PRECONDITION carries an advisory `reason` → a specific
// remediation key. UNKNOWN (and any unmapped reason) falls back to errorClone.
const REASON_KEY: Record<string, string> = {
  SSH_AUTH: "errorSshAuth",
  SSH_HOSTKEY: "errorSshHostkey",
  HTTPS_AUTH: "errorHttpsAuth",
  NOT_FOUND: "errorNotFound",
  NETWORK: "errorNetwork",
  UNKNOWN: "errorClone",
};

type GitStatus = "remote" | "no-remote" | "initialized";
type Mode = "clone" | "existing" | "new" | "remote";

// Mirror the server's task-key derivation (deriveTaskKey) for the live preview,
// emitting "" for empty input so we never prefill a key with nothing to derive.
function previewKey(source: string): string {
  const trimmed = source.trim();

  if (!trimmed) return "";

  const key = deriveTaskKey(trimmed);

  return TASK_KEY_REGEX.test(key) ? key : "";
}

// ADR-093: the registration error surface. A clone PRECONDITION renders its
// advisory `reason` as a specific remediation + a collapsible (redacted) git
// output; a github.com HTTPS_AUTH adds the `gh` hint. Extracted as a pure
// component so each reason branch is unit-testable (the form sets the state via
// an async submit that renderToStaticMarkup cannot drive).
export function CloneErrorBlock({
  errorCode,
  cloneReason,
  cloneDetail,
  serverMessage,
  repoUrl,
}: {
  errorCode: ErrorCode | undefined;
  cloneReason: string | undefined;
  cloneDetail: string | undefined;
  serverMessage?: string;
  repoUrl: string;
}): ReactElement | null {
  const t = useTranslations("projects");
  const alertRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (errorCode) alertRef.current?.focus();
  }, [errorCode]);

  if (!errorCode) return null;

  return (
    <div
      ref={alertRef}
      className="flex flex-col gap-1.5"
      role="alert"
      tabIndex={-1}
    >
      <p className="text-[11.5px] leading-[1.5] text-danger">
        {errorCode === "PRECONDITION" && cloneReason
          ? t(REASON_KEY[cloneReason] ?? "errorClone")
          : t(ERROR_KEY[errorCode])}
      </p>
      {errorCode === "PRECONDITION" &&
      cloneReason === "HTTPS_AUTH" &&
      /github\.com/i.test(repoUrl) ? (
        <p className="text-[11.5px] leading-[1.5] text-mute">
          {t("ghLoginHint")}
        </p>
      ) : null}
      {cloneDetail ? (
        <details className="text-[11.5px] leading-[1.5] text-mute">
          <summary>{t("errorCloneDetail")}</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded-md border border-line bg-paper p-2 font-mono text-[10.5px] text-ink-2">
            {cloneDetail}
          </pre>
        </details>
      ) : null}
      {!cloneDetail && serverMessage ? (
        // A bare-code refusal (CONFIG spans manifest, slug, body and runner
        // references) states its actual reason only in the server message.
        <details className="text-[11.5px] leading-[1.5] text-mute">
          <summary>{t("errorServerResponse")}</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap rounded-md border border-line bg-paper p-2 font-mono text-[10.5px] text-ink-2">
            {serverMessage}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

export function NewProjectForm({
  remote,
}: {
  remote?: RemoteOptions;
}): ReactElement {
  const t = useTranslations("projects");
  const router = useRouter();

  const [mode, setMode] = useState<Mode>(remote?.intent ? "remote" : "clone");
  const [repoUrl, setRepoUrl] = useState("");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [token, setToken] = useState("");
  const [taskKey, setTaskKey] = useState("");
  const [nameDirty, setNameDirty] = useState(false);
  const [taskKeyDirty, setTaskKeyDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [errorCode, setErrorCode] = useState<ErrorCode | undefined>(undefined);
  const [cloneReason, setCloneReason] = useState<string | undefined>(undefined);
  const [cloneDetail, setCloneDetail] = useState<string | undefined>(undefined);
  const [serverMessage, setServerMessage] = useState<string | undefined>(
    undefined,
  );

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorCode(undefined);
    setCloneReason(undefined);
    setCloneDetail(undefined);
    setServerMessage(undefined);
    setPending(true);

    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          repoUrl: repoUrl.trim() || undefined,
          name: name.trim() || undefined,
          target: target.trim() || undefined,
          token: token.trim() || undefined,
          taskKey: taskKey.trim() || undefined,
        }),
      });

      if (res.status === 201) {
        const payload = (await res.json().catch(() => null)) as {
          slug: string;
          gitStatus: GitStatus;
        } | null;

        if (payload?.slug) {
          router.push(
            `/projects/${encodeURIComponent(payload.slug)}?registered=${encodeURIComponent(payload.gitStatus)}`,
          );
        } else {
          setErrorCode("CONFIG");
        }

        return;
      }

      const payload = (await res.json().catch(() => null)) as {
        code?: string;
        message?: string;
        reason?: string;
        detail?: string;
      } | null;
      const code = payload?.code;

      setErrorCode(code && code in ERROR_KEY ? (code as ErrorCode) : "CONFIG");
      setCloneReason(payload?.reason);
      setCloneDetail(payload?.detail);
      setServerMessage(payload?.message);
    } catch {
      setErrorCode("CONFIG");
    } finally {
      setPending(false);
    }
  };

  const canSubmit =
    mode === "clone" ? repoUrl.trim() !== "" : target.trim() !== "";
  const taskKeyInvalid = taskKey.length > 0 && !TASK_KEY_REGEX.test(taskKey);
  // Warn (don't block) when the URL embeds credentials — they'd be stored as
  // entered. Host SSH keys / credential helper are the recommended path.
  const urlHasCreds = /:\/\/[^/@\s]+:[^/@\s]+@/.test(repoUrl);

  const showRemoteTab = Boolean(
    remote && (remote.hosts.length > 0 || Boolean(remote.intent)),
  );

  return (
    <div className="flex flex-col gap-3.5">
      <Tabs
        activeKey={mode}
        ariaLabel={t("modeLabel")}
        items={[
          { key: "clone", label: t("modeClone") },
          { key: "existing", label: t("modeExisting") },
          { key: "new", label: t("modeNew") },
          ...(showRemoteTab
            ? [{ key: "remote", label: t("remote.mode") }]
            : []),
        ]}
        layout="fill"
        mode="radio"
        tone="sans"
        onSelect={(key) => setMode(key as Mode)}
      />

      {mode === "remote" && showRemoteTab && remote ? (
        <RemoteRegistration {...remote} />
      ) : (
        <form
          aria-busy={pending}
          className="flex flex-col gap-3.5"
          onSubmit={handleSubmit}
        >
          {mode === "clone" ? (
            <div className="flex flex-col gap-1.5">
              <TextField
                autoComplete="off"
                id="np-url"
                label={t("urlLabel")}
                name="repoUrl"
                placeholder={t("urlPlaceholder")}
                spellCheck={false}
                type="text"
                value={repoUrl}
                onChange={(url) => {
                  setRepoUrl(url);

                  const derived = deriveRepoNameSafe(url) ?? "";
                  const effectiveName = nameDirty ? name : derived;

                  if (!nameDirty) setName(derived);
                  if (!taskKeyDirty) setTaskKey(previewKey(effectiveName));
                }}
              />
              {urlHasCreds ? (
                <p
                  className="text-[11.5px] leading-[1.5] text-amber"
                  role="alert"
                >
                  {t("warnUrlCreds")}
                </p>
              ) : null}
            </div>
          ) : null}

          {mode === "clone" && /^https?:\/\//i.test(repoUrl) ? (
            <TextField
              autoComplete="off"
              description={t("tokenHint")}
              id="np-token"
              label={t("tokenLabel")}
              name="token"
              placeholder={t("tokenPlaceholder")}
              spellCheck={false}
              type="password"
              value={token}
              onChange={setToken}
            />
          ) : null}

          <TextField
            autoComplete="off"
            id="np-name"
            label={t("nameLabel")}
            name="name"
            placeholder={t("namePlaceholder")}
            spellCheck={false}
            type="text"
            value={name}
            onChange={(v) => {
              setName(v);
              setNameDirty(true);
              if (!taskKeyDirty) setTaskKey(previewKey(v));
            }}
          />

          <TextField
            autoComplete="off"
            id="np-target"
            label={t("locationLabel")}
            name="target"
            placeholder={t("locationPlaceholder")}
            spellCheck={false}
            type="text"
            value={target}
            onChange={setTarget}
          />

          <TextField
            autoComplete="off"
            errorMessage={taskKeyInvalid ? t("taskKeyFormatHint") : null}
            id="np-task-key"
            label={t("taskKeyLabel")}
            name="taskKey"
            placeholder={t("taskKeyPlaceholder")}
            spellCheck={false}
            type="text"
            value={taskKey}
            onChange={(next) => {
              setTaskKeyDirty(true);
              setTaskKey(next.toUpperCase().replace(/[^A-Z0-9]/g, ""));
            }}
          />

          <p className="text-[11.5px] leading-[1.5] text-mute">
            {t("sourceHint")}
          </p>

          <CloneErrorBlock
            cloneDetail={cloneDetail}
            cloneReason={cloneReason}
            errorCode={errorCode}
            repoUrl={repoUrl}
            serverMessage={serverMessage}
          />

          <Button
            fullWidth
            className="mt-2"
            disabled={pending || !canSubmit}
            size="lg"
            type="submit"
            variant="primary"
          >
            {pending ? t("registering") : t("register")}
            <ArrowRightIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
          </Button>
        </form>
      )}
    </div>
  );
}
