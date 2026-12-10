"use client";

import type {
  MemoryAuthoringPatch,
  MemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";

import { diffLines } from "diff";
import { useState } from "react";
import { useTranslations } from "next-intl";

import { PanelSection } from "@/components/settings/panel-section";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField } from "@/components/ui/text-field";

export function MemoryAuthoringSettingsPanel({
  initial,
}: {
  initial: MemoryAuthoringSettings;
}) {
  const t = useTranslations("settings");
  const [settings, setSettings] = useState(initial);
  const [draft, setDraft] = useState(initial.authoringGuide.text);
  const [language, setLanguage] = useState(initial.knowledgeLanguage);
  const [compare, setCompare] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(
    patch: Omit<MemoryAuthoringPatch, "expectedInstallationRevision">,
  ) {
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
        const failure = (await response.json()) as { message?: string };

        throw new Error(failure.message ?? t("memoryAuthoringError"));
      }
      const updated = (await response.json()) as MemoryAuthoringSettings;

      setSettings(updated);
      if (patch.skillChange) setDraft(updated.authoringGuide.text);
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : t("memoryAuthoringError"),
      );
    } finally {
      setPending(false);
    }
  }

  const effective = settings.authoringGuide;
  const comparison = compare
    ? diffLines(settings.builtinAuthoringGuide.text, effective.text)
    : [];
  const canPublish = draft.trim().length > 0 && draft !== effective.text;

  return (
    <PanelSection title={t("memoryAuthoringTitle")}>
      <div className="grid max-w-3xl gap-4">
        <div className="flex flex-wrap items-end gap-3">
          <SelectField
            label={t("knowledgeLanguage")}
            options={[
              { value: "en", label: "English" },
              { value: "ru", label: "Русский" },
            ]}
            value={language}
            onChange={(value) => {
              if (value === "en" || value === "ru") setLanguage(value);
            }}
          />
          <Button
            isDisabled={pending || settings.knowledgeLanguage === language}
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
            isDisabled={pending || !canPublish}
            variant="primary"
            onPress={() =>
              save({ skillChange: { action: "publish", text: draft } })
            }
          >
            {t("memoryAuthoringPublish")}
          </Button>
          <Button
            isDisabled={pending || effective.source === "builtin"}
            variant="secondary"
            onPress={() => save({ skillChange: { action: "restore" } })}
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
            {comparison.map((part) =>
              part.added ? (
                <ins key={"added:" + part.value} className="block">
                  {part.value}
                </ins>
              ) : part.removed ? (
                <del key={"removed:" + part.value} className="block">
                  {part.value}
                </del>
              ) : (
                <span key={"unchanged:" + part.value}>{part.value}</span>
              ),
            )}
          </pre>
        ) : null}
        {error ? (
          <p className="text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </PanelSection>
  );
}
