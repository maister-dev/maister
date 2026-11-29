"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { readApiError } from "@/lib/api-error";

// ADR-132 §d (T20): the sync UI pair.
// - UpstreamSyncButton lives in the editor's breadcrumb action cluster
//   (beside the divergence entry) and owns the target-picker dialog:
//   installed versions POST /sync directly; a discovered-but-uninstalled
//   tag goes through "install & sync" (normal install path, then sync).
// - UpstreamSyncBanner renders whenever `sync_state` is pending — the
//   crash-window recovery surface: Resolve (optional commit message) or
//   Abort. No sweeper touches a pending sync; recovery is user-driven here.
export type SyncPendingState = {
  targetInstallId: string;
  targetRef: string;
  conflictedFiles: string[];
};

export type SyncOptions = {
  targets: { installId: string; versionLabel: string }[];
  source: { sourceId: string; packageName: string; tags: string[] } | null;
};

type SyncOutcome = {
  outcome: "clean" | "conflicted" | "completed";
  conflictedFiles: string[];
  targetRef: string;
};

async function postJson(
  url: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function UpstreamSyncButton({
  packageId,
  sessionId,
  disabled,
  options,
}: {
  packageId: string;
  sessionId: string;
  disabled: boolean;
  options: SyncOptions;
}): ReactElement {
  const t = useTranslations("studio");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runSync(targetInstallId: string): Promise<void> {
    const res = await postJson(`/api/studio/local-packages/${packageId}/sync`, {
      sessionId,
      targetInstallId,
    });

    if (!res.ok) {
      setError(await readApiError(res, tApiErrors));

      return;
    }
    const result = (await res.json()) as SyncOutcome;

    if (result.outcome === "clean") {
      setNotice(t("sync.cleanDone", { label: result.targetRef }));
    } else {
      setNotice(
        t("sync.conflictsFound", { count: result.conflictedFiles.length }),
      );
    }
    setOpen(false);
    router.refresh();
  }

  async function start(): Promise<void> {
    if (!picked) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (picked.startsWith("install:")) {
        // "install & sync" — the tag lands through the NORMAL install path
        // (content-addressed cache), then the sync targets the fresh install.
        const tag = picked.slice("install:".length);
        const res = await postJson("/api/admin/package-installs", {
          sourceId: options.source!.sourceId,
          name: options.source!.packageName,
          version: tag,
        });

        if (!res.ok) {
          setError(await readApiError(res, tApiErrors));

          return;
        }
        const installed = (await res.json()) as { id: string };

        await runSync(installed.id);
      } else {
        await runSync(picked);
      }
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  const hasChoices =
    options.targets.length > 0 || (options.source?.tags.length ?? 0) > 0;

  return (
    <>
      <Button
        data-testid="local-editor-sync"
        disabled={disabled}
        size="sm"
        title={t("sync.button")}
        type="button"
        variant="secondary"
        onClick={() => setOpen(true)}
      >
        <span aria-hidden>⇣</span>
        <span>{t("sync.button")}</span>
      </Button>
      {open ? (
        <ModalSurface
          isOpen
          bodyClassName="space-y-3"
          busy={busy}
          closeLabel={t("sync.close")}
          size="md"
          title={t("sync.dialogTitle")}
          titleId="upstream-sync-title"
          onClose={() => setOpen(false)}
        >
          {hasChoices ? (
            <SelectField
              aria-label={t("sync.targetPick")}
              options={[
                { value: "", label: t("sync.targetPick") },
                ...options.targets.map((target) => ({
                  value: String(target.installId),
                  label: target.versionLabel,
                })),
                ...(options.source?.tags ?? []).map((tag) => ({
                  value: String(`install:${tag}`),
                  label: t("sync.installAndSync", { tag }),
                })),
              ]}
              size="sm"
              testId="sync-target-select"
              value={picked}
              onChange={(nextValue) => setPicked(nextValue)}
            />
          ) : (
            <p className="m-0 text-[12.5px] leading-[1.5] text-mute">
              {t("sync.noTargets")}
            </p>
          )}

          {notice ? (
            <p
              className="m-0 rounded-[8px] border border-line bg-ivory px-3 py-2 text-[12px] text-ink"
              data-testid="sync-notice"
              role="status"
            >
              {notice}
            </p>
          ) : null}
          {error ? (
            <p
              className="m-0 rounded-[8px] border border-danger-line bg-danger-soft px-3 py-2 text-[12px] text-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}

          <div className="flex justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setOpen(false)}
            >
              {t("sync.close")}
            </Button>
            <Button
              data-testid="sync-start"
              disabled={busy || !picked}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void start()}
            >
              {t("sync.start")}
            </Button>
          </div>
        </ModalSurface>
      ) : null}
    </>
  );
}

export function UpstreamSyncBanner({
  packageId,
  sessionId,
  pending,
  disabled,
}: {
  packageId: string;
  sessionId: string;
  pending: SyncPendingState;
  disabled: boolean;
}): ReactElement {
  const t = useTranslations("studio");
  const tApiErrors = useTranslations("apiErrors");
  const feedback = useFeedback();
  const router = useRouter();
  const [busy, setBusy] = useState<"resolve" | "abort" | null>(null);
  const [confirmingAbort, setConfirmingAbort] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function act(op: "resolve" | "abort"): Promise<void> {
    setBusy(op);
    setError(null);
    try {
      const res = await postJson(
        `/api/studio/local-packages/${packageId}/sync/${op}`,
        op === "resolve"
          ? {
              sessionId,
              ...(message.trim() !== ""
                ? { commitMessage: message.trim() }
                : {}),
            }
          : { sessionId },
      );

      if (!res.ok) {
        const message = await readApiError(res, tApiErrors);

        setError(message);
        feedback.error({
          message,
          mutationId: `sync:${packageId}:${sessionId}:${op}`,
        });

        return;
      }
      feedback.success({
        message: t(op === "abort" ? "sync.abortDone" : "sync.resolveDone"),
        mutationId: `sync:${packageId}:${sessionId}:${op}`,
      });
      if (op === "abort") setConfirmingAbort(false);
      router.refresh();
    } catch {
      const message = tApiErrors("requestFailed");

      setError(message);
      feedback.error({
        message,
        mutationId: `sync:${packageId}:${sessionId}:${op}`,
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div
        className="mb-3 flex flex-col gap-2 rounded-[12px] border border-amber/50 bg-amber/10 px-4 py-3"
        data-testid="sync-banner"
        role="alert"
      >
        <p className="m-0 text-[13px] font-semibold text-ink">
          {t("sync.bannerTitle", { label: pending.targetRef })}
        </p>
        {pending.conflictedFiles.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0 font-mono text-[11.5px] text-ink-2">
            {pending.conflictedFiles.map((file) => (
              <li key={file} data-testid="sync-conflicted-file">
                {file}
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-[12px] text-mute">{t("sync.bannerNoList")}</p>
        )}
        {error ? (
          <p
            className="m-0 rounded-[8px] border border-danger-line bg-danger-soft px-3 py-2 text-[12px] text-danger"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <TextField
            aria-label={t("sync.resolveMessagePlaceholder")}
            disabled={disabled || busy !== null}
            placeholder={t("sync.resolveMessagePlaceholder")}
            size="sm"
            testId="sync-resolve-message"
            type="text"
            value={message}
            onChange={(nextValue) => setMessage(nextValue)}
          />
          <Button
            data-testid="sync-resolve"
            disabled={disabled || busy !== null}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void act("resolve")}
          >
            {t("sync.resolve")}
          </Button>
          <Button
            data-testid="sync-abort"
            disabled={disabled || busy !== null}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={() => {
              setConfirmingAbort(true);
            }}
          >
            {t("sync.abort")}
          </Button>
        </div>
      </div>
      {confirmingAbort ? (
        <ConfirmDialog
          body={t("sync.abortConfirm")}
          busy={busy !== null}
          cancelLabel={t("sync.close")}
          testId="sync-abort-confirm"
          title={t("sync.abortConfirmTitle")}
          titleId="sync-abort-confirm-title"
          onClose={() => setConfirmingAbort(false)}
        >
          <div className="flex justify-end gap-2">
            <Button
              data-testid="sync-abort-confirm-cancel"
              disabled={busy !== null}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setConfirmingAbort(false)}
            >
              {t("sync.close")}
            </Button>
            <Button
              data-testid="sync-abort-confirm-submit"
              disabled={busy !== null}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={() => void act("abort")}
            >
              {t("sync.abort")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
