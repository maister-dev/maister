"use client";

import type { ReactElement } from "react";
import type { WorkspaceReference } from "./workspace-note-body";
import type { KnowledgeDelivery } from "./knowledge-client";

import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";

import {
  knowledgeDeliveryKey,
  knowledgeClientErrorKey,
} from "./knowledge-client";

import { Button } from "@/components/ui/button";
import { MaisterError, isMaisterErrorCode } from "@/lib/errors-core";

const previewShape = z.object({
  previewToken: z.string(),
  entries: z.array(
    z.object({
      path: z.string(),
      outcome: z.enum([
        "create",
        "edit",
        "unchanged",
        "conflict",
        "unsupported",
      ]),
      problem: z.string().optional(),
      diff: z.string().optional(),
    }),
  ),
});
const receiptShape = z.object({
  created: z.number(),
  revised: z.number(),
  unchanged: z.number(),
});
const exportPreviewShape = z.object({
  linkedPages: z.array(z.object({ id: z.string(), title: z.string() })),
});

type Preview = z.infer<typeof previewShape>;
type ExportPreview = z.infer<typeof exportPreviewShape>;

async function responsePayload(response: Response): Promise<unknown> {
  const payload: unknown = await response.json().catch(() => null);

  if (!response.ok) {
    const code =
      payload && typeof payload === "object" && "code" in payload
        ? payload.code
        : null;

    throw new MaisterError(
      isMaisterErrorCode(code) ? code : "CRASH",
      "Snapshot request failed",
    );
  }

  return payload;
}

export function WorkspaceSnapshot({
  projectId,
  canImport,
  folders,
  items,
}: {
  projectId: string;
  canImport: boolean;
  folders: readonly { path: string }[];
  items: readonly WorkspaceReference[];
}): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const [folderPaths, setFolders] = useState<readonly string[]>([]);
  const [recordIds, setRecords] = useState<readonly string[]>([]);
  const [additionalPages, setAdditionalPages] = useState<
    ExportPreview["linkedPages"]
  >([]);
  const [exportPreview, setExportPreview] = useState<ExportPreview | null>(
    null,
  );
  const [archive, setArchive] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [resolutions, setResolutions] = useState<
    Record<string, "keep" | "replace">
  >({});
  const [receipt, setReceipt] = useState<z.infer<typeof receiptShape> | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const delivery = useRef<KnowledgeDelivery | null>(null);
  const root = "/api/knowledge/snapshots";

  async function reviewExport(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${root}/export`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ projectId, folderPaths, recordIds }),
      });

      setExportPreview(
        exportPreviewShape.parse(await responsePayload(response)),
      );
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      setBusy(false);
    }
  }

  async function download(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${root}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, folderPaths, recordIds }),
      });

      if (!response.ok) await responsePayload(response);
      const href = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");

      link.href = href;
      link.download = "knowledge.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      setBusy(false);
    }
  }

  async function reviewImport(): Promise<void> {
    if (!archive) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();

      form.set("projectId", projectId);
      form.set("archive", archive);
      const response = await fetch(`${root}/import/preview`, {
        method: "POST",
        body: form,
      });

      setPreview(previewShape.parse(await responsePayload(response)));
      setResolutions({});
      setReceipt(null);
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      setBusy(false);
    }
  }

  async function importArchive(): Promise<void> {
    if (!archive || !preview) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();

      form.set("projectId", projectId);
      form.set("archive", archive);
      form.set("previewToken", preview.previewToken);
      form.set("resolutions", JSON.stringify(resolutions));
      form.set(
        "idempotencyKey",
        knowledgeDeliveryKey(delivery, {
          preview: preview.previewToken,
          resolutions,
        }),
      );
      const response = await fetch(`${root}/import/apply`, {
        method: "POST",
        body: form,
      });

      setReceipt(receiptShape.parse(await responsePayload(response)));
      router.refresh();
    } catch (failure) {
      setError(t(knowledgeClientErrorKey(failure)));
    } finally {
      setBusy(false);
    }
  }

  function option(
    value: string,
    label: string,
    selected: readonly string[],
    setSelected: (values: readonly string[]) => void,
  ): ReactElement {
    return (
      <label key={value} className="flex items-center gap-2">
        <input
          checked={selected.includes(value)}
          type="checkbox"
          onChange={(event) => {
            setExportPreview(null);
            setSelected(
              event.currentTarget.checked
                ? [...selected, value]
                : selected.filter((previous) => previous !== value),
            );
          }}
        />
        {label}
      </label>
    );
  }

  return (
    <details className="mt-3 border-t border-line pt-3">
      <summary className="cursor-pointer text-sm font-semibold text-ink">
        {t("workspace.snapshot.title")}
      </summary>
      <div className="grid gap-3 pt-3">
        <fieldset className="grid gap-2" disabled={busy}>
          <legend className="pb-2 text-xs text-mute">
            {t("workspace.snapshot.select")}
          </legend>
          {folders.map(({ path }) =>
            option(path, path, folderPaths, setFolders),
          )}
          {items.map(({ id, label }) =>
            option(id, label, recordIds, setRecords),
          )}
          {additionalPages
            .filter(({ id }) => !items.some((item) => item.id === id))
            .map(({ id, title }) => option(id, title, recordIds, setRecords))}
          {exportPreview ? (
            <>
              {exportPreview.linkedPages.length > 0 && (
                <div className="grid gap-2">
                  <h3 className="text-sm font-semibold">
                    {t("workspace.snapshot.linkedPages")}
                  </h3>
                  <p className="text-xs text-mute">
                    {t("workspace.snapshot.linkedPagesHint")}
                  </p>
                  {exportPreview.linkedPages.map((linked) => (
                    <Button
                      key={linked.id}
                      size="sm"
                      onPress={() => {
                        setAdditionalPages((pages) => [
                          ...pages.filter(({ id }) => id !== linked.id),
                          linked,
                        ]);
                        setRecords((ids) => [...ids, linked.id]);
                        setExportPreview(null);
                      }}
                    >
                      {t("workspace.snapshot.includeLinkedPage", {
                        title: linked.title,
                      })}
                    </Button>
                  ))}
                </div>
              )}
              <Button
                isDisabled={busy}
                size="sm"
                onPress={() => void download()}
              >
                {t("workspace.snapshot.export")}
              </Button>
            </>
          ) : (
            <Button
              isDisabled={busy || (!folderPaths.length && !recordIds.length)}
              size="sm"
              onPress={() => void reviewExport()}
            >
              {t("workspace.snapshot.reviewExport")}
            </Button>
          )}
        </fieldset>
        {canImport && (
          <fieldset
            className="grid gap-2 border-t border-line pt-3"
            disabled={busy}
          >
            <label className="grid gap-1 text-xs text-ink">
              {t("workspace.snapshot.archive")}
              <input
                accept=".zip,application/zip"
                className="w-full text-xs"
                type="file"
                onChange={(event) => {
                  setArchive(event.currentTarget.files?.[0] ?? null);
                  setPreview(null);
                  setReceipt(null);
                }}
              />
            </label>
            <Button
              isDisabled={busy || !archive}
              size="sm"
              onPress={() => void reviewImport()}
            >
              {t("workspace.snapshot.preview")}
            </Button>
          </fieldset>
        )}
        {error && (
          <p className="text-sm text-danger" role="alert">
            {error}
          </p>
        )}
        {preview && !receipt && (
          <section className="grid gap-2">
            <ul className="grid gap-2">
              {preview.entries.map((entry) => (
                <li key={entry.path} className="grid gap-1 text-xs">
                  <p className="break-words font-medium">{entry.path}</p>
                  <p className="text-mute">
                    {t(`workspace.snapshot.outcome.${entry.outcome}`)}
                  </p>
                  {entry.problem && (
                    <p>
                      {t.has(`workspace.snapshot.problem.${entry.problem}`)
                        ? t(`workspace.snapshot.problem.${entry.problem}`)
                        : t("errorInput")}
                    </p>
                  )}
                  {entry.diff && (
                    <details>
                      <summary>{t("workspace.snapshot.diff")}</summary>
                      <pre className="whitespace-pre-wrap break-words">
                        {entry.diff}
                      </pre>
                    </details>
                  )}
                  {entry.outcome === "conflict" && (
                    <select
                      aria-label={entry.path}
                      disabled={busy}
                      value={resolutions[entry.path] ?? ""}
                      onChange={(event) => {
                        const choice = event.currentTarget.value;

                        setResolutions((previous) => {
                          const next = { ...previous };

                          if (choice === "keep" || choice === "replace")
                            next[entry.path] = choice;
                          else delete next[entry.path];

                          return next;
                        });
                      }}
                    >
                      <option value="">{t("workspace.snapshot.choose")}</option>
                      <option value="keep">
                        {t("workspace.snapshot.keep")}
                      </option>
                      {(entry.problem === "both_changed" ||
                        entry.problem === "existing_editable_path") && (
                        <option value="replace">
                          {t("workspace.snapshot.replace")}
                        </option>
                      )}
                    </select>
                  )}
                </li>
              ))}
            </ul>
            <Button
              isDisabled={
                busy ||
                preview.entries.some(
                  (entry) =>
                    entry.outcome === "conflict" &&
                    !Object.hasOwn(resolutions, entry.path),
                )
              }
              size="sm"
              onPress={() => void importArchive()}
            >
              {t("workspace.snapshot.apply")}
            </Button>
          </section>
        )}
        {receipt && (
          <p className="text-xs text-mute" role="status">
            {t("workspace.snapshot.receipt", receipt)}
          </p>
        )}
      </div>
    </details>
  );
}
