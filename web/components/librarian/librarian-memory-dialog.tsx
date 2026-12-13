"use client";

import type { ReactElement } from "react";
import type { MemoryItemView } from "@/lib/librarian/memory";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";

import { ModalSurface } from "@/components/ui/modal";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";

type MemoryKind = MemoryItemView["kind"];
type MemoryScope = MemoryItemView["scope"];

type MemoryList = {
  items: MemoryItemView[];
  memoryEnabledNextSegment: boolean;
};

export function LibrarianMemoryDialog(input: {
  open: boolean;
  onClose: () => void;
}): ReactElement | null {
  const t = useTranslations("librarian");
  const [list, setList] = useState<MemoryList | null>(null);
  const [kind, setKind] = useState<MemoryKind>("fact");
  const [scope, setScope] = useState<MemoryScope>("general");
  const [projectSlug, setProjectSlug] = useState("");
  const [content, setContent] = useState("");
  const [editing, setEditing] = useState<MemoryItemView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [pendingForgetId, setPendingForgetId] = useState<string | null>(null);
  const [forgetError, setForgetError] = useState(false);

  const refresh = useCallback(
    (): Promise<void> =>
      fetch("/api/librarian/memory", { cache: "no-store" }).then(
        async (response) => {
          if (!response.ok) throw new Error("memory list unavailable");
          setList((await response.json()) as MemoryList);
        },
      ),
    [],
  );

  useEffect(() => {
    if (input.open) void refresh().catch(() => setError(true));
  }, [input.open, refresh]);

  async function save(): Promise<void> {
    if (!content.trim() || busy) return;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(
        editing
          ? `/api/librarian/memory/${encodeURIComponent(editing.id)}`
          : "/api/librarian/memory",
        {
          method: editing ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            editing
              ? {
                  expectedRevision: editing.revision,
                  kind,
                  content,
                }
              : {
                  kind,
                  content,
                  scope,
                  ...(scope === "project"
                    ? { projectSlug: projectSlug.trim() }
                    : {}),
                },
          ),
        },
      );

      if (!response.ok) throw new Error("memory save refused");
      setEditing(null);
      setContent("");
      await refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  async function forget(itemId: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setForgetError(false);
    try {
      const response = await fetch(
        `/api/librarian/memory/${encodeURIComponent(itemId)}`,
        {
          method: "DELETE",
        },
      );

      if (!response.ok) throw new Error("memory forget refused");
      setPendingForgetId(null);
      await refresh().catch(() => setError(true));
    } catch {
      setForgetError(true);
    } finally {
      setBusy(false);
    }
  }

  async function setNextSegmentEnabled(enabled: boolean): Promise<void> {
    setError(false);
    const response = await fetch("/api/librarian/conversation", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ memoryEnabledNextSegment: enabled }),
    }).catch(() => null);

    if (!response || !response.ok) setError(true);
    else await refresh().catch(() => setError(true));
  }

  return (
    <ModalSurface
      bodyClassName="space-y-4"
      busy={busy}
      closeLabel={t("memoryClose")}
      isOpen={input.open}
      size="lg"
      testId="librarian-memory-dialog"
      title={t("memoryTitle")}
      onClose={input.onClose}
    >
      <CheckboxField
        isSelected={list?.memoryEnabledNextSegment ?? true}
        onChange={(nextValue) => void setNextSegmentEnabled(nextValue)}
      >
        {t("memoryUseNextSegment")}
      </CheckboxField>
      <ul aria-label={t("memoryItemsLabel")} className="my-4 space-y-2 pl-0">
        {list?.items.map((item) => (
          <li
            key={item.id}
            className="list-none rounded-lg border border-line p-3 text-sm"
          >
            <p className="m-0">
              {item.excludedReason === "source_unavailable"
                ? t("messageUnavailable")
                : item.content}
            </p>
            <p className="mt-1 text-xs text-mute">
              {t(`memoryKind_${item.kind}`)} ·{" "}
              {item.scope === "project" ? item.projectSlug : t("memoryGeneral")}
              {item.excludedReason === "expired"
                ? ` · ${t("memoryExpired")}`
                : ""}
            </p>
            <div className="mt-2 flex gap-3">
              <Button
                disabled={busy || item.excludedReason === "source_unavailable"}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  setEditing(item);
                  setKind(item.kind);
                  setContent(item.content);
                  setScope(item.scope);
                  setProjectSlug(item.projectSlug ?? "");
                }}
              >
                {t("memoryEdit")}
              </Button>
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  setForgetError(false);
                  setPendingForgetId(item.id);
                }}
              >
                {t("memoryForget")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <form
        className="space-y-2 border-t border-line pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h3 className="m-0 text-sm font-semibold">
          {editing ? t("memoryEdit") : t("memoryAdd")}
        </h3>
        <TextareaField
          aria-label={t("memoryContent")}
          font="sans"
          maxLength={32000}
          value={content}
          onChange={setContent}
        />
        <div className="flex gap-2">
          <SelectField
            aria-label={t("memoryKind")}
            options={[
              ...(["preference", "goal", "commitment", "fact"] as const).map(
                (value) => ({
                  value: String(value),
                  label: t(`memoryKind_${value}`),
                }),
              ),
            ]}
            size="sm"
            value={kind}
            onChange={(nextValue) => setKind(nextValue as MemoryKind)}
          />
          {!editing ? (
            <SelectField
              aria-label={t("memoryScope")}
              options={[
                { value: "general", label: t("memoryGeneral") },
                { value: "project", label: t("memoryProject") },
              ]}
              size="sm"
              value={scope}
              onChange={(nextValue) => setScope(nextValue as MemoryScope)}
            />
          ) : null}
        </div>
        {!editing && scope === "project" ? (
          <TextField
            aria-label={t("memoryProjectSlug")}
            size="sm"
            value={projectSlug}
            onChange={(nextValue) => setProjectSlug(nextValue)}
          />
        ) : null}
        <div className="flex gap-3">
          <Button
            disabled={busy || !content.trim()}
            size="sm"
            type="submit"
            variant="primary"
          >
            {t("memorySave")}
          </Button>
          {editing ? (
            <Button
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                setEditing(null);
                setContent("");
              }}
            >
              {t("memoryCancelEdit")}
            </Button>
          ) : null}
        </div>
      </form>
      {error ? (
        <p className="mt-3 text-sm text-red-700" role="alert">
          {t("memoryError")}
        </p>
      ) : null}
      {pendingForgetId ? (
        <ConfirmDialog
          body={t("memoryForgetConfirmBody")}
          busy={busy}
          cancelLabel={t("cancel")}
          testId="librarian-memory-forget-confirm"
          title={t("memoryForget")}
          titleId="librarian-memory-forget-title"
          onClose={() => setPendingForgetId(null)}
        >
          {forgetError && (
            <p className="text-sm text-danger" role="alert">
              {t("memoryError")}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setPendingForgetId(null)}
            >
              {t("cancel")}
            </Button>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="danger"
              onClick={() => void forget(pendingForgetId)}
            >
              {t("memoryForget")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </ModalSurface>
  );
}
