"use client";

import type {
  MemoryAuthoringPatch,
  MemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";

import { diffLines } from "diff";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { PanelSection } from "@/components/settings/panel-section";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField } from "@/components/ui/text-field";

const guide = z.object({
  digest: z.string(),
  revision: z.string(),
  source: z.enum(["builtin", "override"]),
  text: z.string(),
});
const authoringSettings = z.object({
  installationRevision: z.number(),
  knowledgeLanguage: z.enum(["en", "ru"]),
  authoringGuide: guide,
  builtinAuthoringGuide: guide,
});
const errorBody = z.object({
  details: z.object({ reason: z.string() }).optional(),
});

export function MemoryAuthoringSettingsPanel({
  initial,
}: {
  initial: MemoryAuthoringSettings;
}) {
  const t = useTranslations("settings");
  const common = useTranslations("common");
  const restoreTitleId = useId();
  const [settings, setSettings] = useState(initial);
  const [draft, setDraft] = useState(initial.authoringGuide.text);
  const [language, setLanguage] = useState(initial.knowledgeLanguage);
  const [compare, setCompare] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<"save" | "load" | null>(null);
  const [stale, setStale] = useState(false);

  async function save(
    patch: Omit<MemoryAuthoringPatch, "expectedInstallationRevision">,
  ): Promise<void> {
    if (pending || stale) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/brain-settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...patch,
          expectedInstallationRevision: settings.installationRevision,
        }),
      });

      if (!response.ok) {
        const failure = errorBody.safeParse(
          await response.json().catch(() => null),
        );

        if (
          response.status === 409 &&
          failure.data?.details?.reason === "stale_authoring_settings"
        )
          setStale(true);
        else setError("save");

        return;
      }
      const updated = authoringSettings.parse(await response.json());

      setSettings(updated);
      if (patch.skillChange) setDraft(updated.authoringGuide.text);
      if (patch.skillChange?.action === "restore") setRestoreOpen(false);
    } catch {
      setError("save");
    } finally {
      setPending(false);
    }
  }

  async function reload(): Promise<void> {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/brain-settings", {
        cache: "no-store",
      });

      if (!response.ok) throw new Error("Memory authoring refresh refused");
      const updated = authoringSettings.parse(await response.json());

      if (draft === settings.authoringGuide.text)
        setDraft(updated.authoringGuide.text);
      if (language === settings.knowledgeLanguage)
        setLanguage(updated.knowledgeLanguage);
      setSettings(updated);
      setStale(false);
      setRestoreOpen(false);
    } catch {
      setError("load");
    } finally {
      setPending(false);
    }
  }

  const effective = settings.authoringGuide;
  const comparison = compare
    ? diffLines(settings.builtinAuthoringGuide.text, effective.text)
    : [];
  const canPublish = draft.trim().length > 0 && draft !== effective.text;
  const status = (
    <>
      {stale && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-danger" role="alert">
            {t("memoryAuthoringStale")}
          </p>
          <Button isDisabled={pending} variant="secondary" onPress={reload}>
            {common("retry")}
          </Button>
        </div>
      )}
      {error && (
        <p className="text-danger" role="alert">
          {t(
            error === "load"
              ? "memoryAuthoringReloadError"
              : "memoryAuthoringError",
          )}
        </p>
      )}
    </>
  );

  return (
    <PanelSection title={t("memoryAuthoringTitle")}>
      <div className="grid max-w-3xl gap-4">
        <div className="flex flex-wrap items-end gap-3">
          <SelectField
            label={t("knowledgeLanguage")}
            options={[
              { value: "en", label: t("memoryAuthoringLangEn") },
              { value: "ru", label: t("memoryAuthoringLangRu") },
            ]}
            value={language}
            onChange={(value) => {
              if (value === "en" || value === "ru") setLanguage(value);
            }}
          />
          <Button
            isDisabled={
              pending || stale || settings.knowledgeLanguage === language
            }
            variant="secondary"
            onPress={() => save({ knowledgeLanguage: language })}
          >
            {t("save")}
          </Button>
        </div>
        <p className="m-0 break-all font-mono text-xs text-mute">
          {t(
            effective.source === "builtin"
              ? "memoryAuthoringBuiltin"
              : "memoryAuthoringOverride",
          )}{" "}
          · {effective.revision}
        </p>
        <TextareaField
          isDisabled={pending}
          label={t("memoryAuthoringText")}
          maxLength={32000}
          rows={12}
          value={draft}
          onChange={setDraft}
        />
        <div className="flex flex-wrap gap-2">
          <Button
            isDisabled={pending || stale || !canPublish}
            variant="primary"
            onPress={() =>
              save({ skillChange: { action: "publish", text: draft } })
            }
          >
            {t("memoryAuthoringPublish")}
          </Button>
          <Button
            isDisabled={pending || stale || effective.source === "builtin"}
            variant="danger"
            onPress={() => {
              setError(null);
              setRestoreOpen(true);
            }}
          >
            {t("memoryAuthoringRestore")}
          </Button>
          <Button variant="secondary" onPress={() => setCompare(!compare)}>
            {t(
              compare
                ? "memoryAuthoringHideComparison"
                : "memoryAuthoringCompare",
            )}
          </Button>
        </div>
        {compare ? (
          <pre
            aria-label={t("memoryAuthoringCompare")}
            className="max-h-96 overflow-auto whitespace-pre-wrap rounded border border-line p-4 text-xs"
          >
            {comparison.map((part, index) =>
              part.added ? (
                <ins key={"added:" + index} className="block">
                  {part.value}
                </ins>
              ) : part.removed ? (
                <del key={"removed:" + index} className="block">
                  {part.value}
                </del>
              ) : (
                <span key={"unchanged:" + index}>{part.value}</span>
              ),
            )}
          </pre>
        ) : null}
        {!restoreOpen && status}
        {restoreOpen && (
          <ConfirmDialog
            body={t("memoryAuthoringRestoreConfirmation")}
            busy={pending}
            cancelLabel={common("cancel")}
            testId="memory-authoring-restore"
            title={t("memoryAuthoringRestore")}
            titleId={restoreTitleId}
            onClose={() => setRestoreOpen(false)}
          >
            {status}
            <div className="flex justify-end gap-2">
              <Button
                isDisabled={pending}
                onPress={() => setRestoreOpen(false)}
              >
                {common("cancel")}
              </Button>
              <Button
                isDisabled={pending || stale}
                variant="danger"
                onPress={() => save({ skillChange: { action: "restore" } })}
              >
                {t("memoryAuthoringRestore")}
              </Button>
            </div>
          </ConfirmDialog>
        )}
      </div>
    </PanelSection>
  );
}
