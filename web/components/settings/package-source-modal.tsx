"use client";

import type { ReactElement } from "react";

import { TrashIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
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

export function PackageSourceModal({
  mode,
  source,
  onClose,
  onSaved,
}: PackageSourceModalProps): ReactElement {
  const t = useTranslations("settings");
  const tApi = useTranslations("apiErrors");
  const [url, setUrl] = useState(source?.url ?? "");
  const [kind, setKind] = useState<"git" | "local">(source?.kind ?? "git");
  const [baseBranch, setBaseBranch] = useState(source?.baseBranch ?? "");
  const [note, setNote] = useState(source?.note ?? "");
  const [enabled, setEnabled] = useState(source?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function save(): Promise<void> {
    if (busy || (mode === "edit" && !source)) return;

    setBusy(true);
    setError(null);

    const trimmedBase = baseBranch.trim();
    const editing = mode === "edit" && source;
    const fields = editing
      ? {
          enabled,
          note,
          // Null clears the override and restores branch detection.
          ...(editing.kind === "git"
            ? { baseBranch: trimmedBase || null }
            : {}),
        }
      : {
          url,
          kind,
          ...(kind === "git" && trimmedBase ? { baseBranch: trimmedBase } : {}),
          ...(note ? { note } : {}),
          enabled,
        };

    try {
      const endpoint = editing
        ? `/api/admin/package-sources/${encodeURIComponent(editing.id)}`
        : "/api/admin/package-sources";
      const res = await fetch(endpoint, {
        method: editing ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fields),
      });

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        setError(
          !editing && failure?.code === "CONFLICT"
            ? t("pkgSourceUrlInUse")
            : apiErrorText(failure, tApi),
        );

        return;
      }
    } catch {
      setError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onSaved();
  }

  async function remove(): Promise<void> {
    if (!source || busy) return;

    setBusy(true);
    setDeleteError(null);

    try {
      const res = await fetch(
        `/api/admin/package-sources/${encodeURIComponent(source.id)}`,
        {
          method: "DELETE",
        },
      );

      if (!res.ok) {
        const failure = await readApiErrorBody(res);

        setDeleteError(
          failure?.code === "CONFLICT"
            ? t("pkgSourceDeleteReferenced")
            : apiErrorText(failure, tApi),
        );

        return;
      }
    } catch {
      setDeleteError(tApi("requestFailed"));

      return;
    } finally {
      setBusy(false);
    }

    onSaved();
  }

  const editor = (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("cancel")}
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          {mode === "edit" ? (
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={() => {
                setDeleteError(null);
                setConfirmingDelete(true);
              }}
            >
              <TrashIcon aria-hidden="true" className="size-4" />
              {t("delete")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button disabled={busy} size="sm" type="button" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              disabled={busy || url.length === 0}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void save()}
            >
              {busy ? t("saving") : t("save")}
            </Button>
          </div>
        </div>
      }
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
            disabled={busy || mode === "edit"}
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
            disabled={busy}
            label={t("pkgSourceBaseBranch")}
            placeholder={t("pkgSourceBaseBranchHint")}
            size="sm"
            value={baseBranch}
            onChange={(nextValue) => setBaseBranch(nextValue)}
          />
        ) : null}

        <TextField
          disabled={busy}
          label={t("pkgSourceNote")}
          size="sm"
          value={note}
          onChange={(nextValue) => setNote(nextValue)}
        />

        <CheckboxField
          disabled={busy}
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
      </div>
    </ModalSurface>
  );

  return (
    <>
      {editor}
      {confirmingDelete ? (
        <ConfirmDeleteDialog
          body={t("pkgSourceDeleteConfirm")}
          busy={busy}
          cancelLabel={t("cancel")}
          confirmLabel={t("delete")}
          error={deleteError}
          testId="package-source-delete-confirm"
          title={t("pkgSourceDeleteTitle")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </>
  );
}
