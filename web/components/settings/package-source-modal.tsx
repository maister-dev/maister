"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { Tabs } from "@/components/navigation/tabs";
import { ModalSurface } from "@/components/ui/modal";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

export interface PackageSourceRow {
  id: string;
  url: string;
  // ADR-132: source kind — `local` = an admin-registered host directory with
  // digest-as-version discovery; `baseBranch` = the publish PR base override
  // (git sources only).
  kind: "git" | "local";
  baseBranch: string | null;
  enabled: boolean;
  note: string | null;
  discovered: Array<{
    name: string;
    dir: string;
    tags: string[];
    digestVersionLabel?: string;
  }>;
  lastCheckedAt: string | null;
  builtIn: boolean;
}

export interface PackageSourceModalProps {
  mode: "create" | "edit";
  source?: PackageSourceRow;
  onClose: () => void;
  onSaved: () => void;
}

async function sendJson(
  url: string,
  method: "POST" | "PATCH" | "DELETE",
  body?: unknown,
): Promise<{ ok: boolean; message?: string }> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as {
      message?: string;
      code?: string;
    } | null;

    return {
      ok: false,
      message:
        payload?.message ?? payload?.code ?? `Request failed: ${res.status}`,
    };
  }

  return { ok: true };
}

export function PackageSourceModal({
  mode,
  source,
  onClose,
  onSaved,
}: PackageSourceModalProps): ReactElement {
  const t = useTranslations("settings");
  const [url, setUrl] = useState(source?.url ?? "");
  const [kind, setKind] = useState<"git" | "local">(source?.kind ?? "git");
  const [baseBranch, setBaseBranch] = useState(source?.baseBranch ?? "");
  const [note, setNote] = useState(source?.note ?? "");
  const [enabled, setEnabled] = useState(source?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);

    const trimmedBase = baseBranch.trim();
    const result =
      mode === "create"
        ? await sendJson("/api/admin/package-sources", "POST", {
            url,
            kind,
            ...(kind === "git" && trimmedBase
              ? { baseBranch: trimmedBase }
              : {}),
            ...(note ? { note } : {}),
            enabled,
          })
        : await sendJson(`/api/admin/package-sources/${source!.id}`, "PATCH", {
            enabled,
            note,
            // ADR-132 SET/CLEAR symmetry: empty field clears back to
            // auto-detect (explicit null), git sources only.
            ...(source!.kind === "git"
              ? { baseBranch: trimmedBase ? trimmedBase : null }
              : {}),
          });

    setBusy(false);
    if (!result.ok) {
      setError(result.message ?? "failed");

      return;
    }
    onSaved();
  }

  async function remove(): Promise<void> {
    if (!confirmingDelete) {
      setConfirmingDelete(true);

      return;
    }
    setBusy(true);
    setError(null);

    const result = await sendJson(
      `/api/admin/package-sources/${source!.id}`,
      "DELETE",
    );

    setBusy(false);
    if (!result.ok) {
      setError(result.message ?? "failed");
      setConfirmingDelete(false);

      return;
    }
    onSaved();
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      size="md"
      title={mode === "create" ? t("pkgSourceAdd") : t("pkgSourceEdit")}
      titleId="package-source-modal-title"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <span className={FIELD_LABEL_CLASS}>{t("pkgSourceKind")}</span>
          <Tabs
            activeKey={kind}
            ariaLabel={t("pkgSourceKind")}
            disabled={mode === "edit"}
            items={[
              { key: "git", label: t("pkgSourceKindGit") },
              { key: "local", label: t("pkgSourceKindLocal") },
            ]}
            mode="radio"
            onSelect={(option) => {
              if (option === "git" || option === "local") setKind(option);
            }}
          />
        </div>

        <TextField
          disabled={mode === "edit"}
          label={kind === "local" ? t("pkgSourceLocalPath") : t("pkgSourceUrl")}
          placeholder={
            kind === "local"
              ? "/Users/dev/maister-plugins"
              : "github.com/org/maister-plugins"
          }
          size="sm"
          value={url}
          onChange={(nextValue) => setUrl(nextValue)}
        />

        {kind === "git" ? (
          <TextField
            label={t("pkgSourceBaseBranch")}
            placeholder={t("pkgSourceBaseBranchHint")}
            size="sm"
            value={baseBranch}
            onChange={(nextValue) => setBaseBranch(nextValue)}
          />
        ) : null}

        <TextField
          label={t("pkgSourceNote")}
          size="sm"
          value={note}
          onChange={(nextValue) => setNote(nextValue)}
        />

        <CheckboxField
          isSelected={enabled}
          onChange={(nextValue) => setEnabled(nextValue)}
        >
          {t("pkgSourceEnabled")}
        </CheckboxField>

        {error ? (
          <p className="m-0 text-[12px] text-red-600" role="alert">
            {error}
          </p>
        ) : null}

        <div className="flex items-center justify-between gap-3">
          {mode === "edit" ? (
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={remove}
            >
              {confirmingDelete ? t("pkgSourceDeleteConfirm") : t("delete")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onClose}
            >
              {t("cancel")}
            </Button>
            <Button
              disabled={busy || url.length === 0}
              size="sm"
              type="button"
              variant="primary"
              onClick={save}
            >
              {t("save")}
            </Button>
          </div>
        </div>
      </div>
    </ModalSurface>
  );
}
