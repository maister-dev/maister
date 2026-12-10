"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

type Language = "en" | "ru" | null;

export function PersonalMemoryPreferences({
  personalMemoryLanguage,
  suggestPersonalLessonsAfterScratch,
}: {
  personalMemoryLanguage: Language;
  suggestPersonalLessonsAfterScratch: boolean;
}): ReactElement {
  const t = useTranslations("knowledge");
  const settings = useTranslations("settings");
  const memory = useTranslations("librarian");
  const [language, setLanguage] = useState(personalMemoryLanguage);
  const [suggest, setSuggest] = useState(suggestPersonalLessonsAfterScratch);
  const [saved, setSaved] = useState({ language, suggest });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function save(): Promise<void> {
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/api/librarian/conversation", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          personalMemoryLanguage: language,
          suggestPersonalLessonsAfterScratch: suggest,
        }),
      });

      if (!response.ok)
        throw new Error("Personal memory settings were refused");
      setSaved({ language, suggest });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="rounded-xl border border-line bg-paper p-4">
      <summary className="cursor-pointer text-sm font-semibold">
        {settings("memoryAuthoringTitle")}
      </summary>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <SelectField
          isDisabled={busy}
          label={t("workspace.personalLanguage")}
          options={[
            { value: "inherit", label: settings("workspaceInheritLanguage") },
            { value: "en", label: settings("memoryAuthoringLangEn") },
            { value: "ru", label: settings("memoryAuthoringLangRu") },
          ]}
          size="sm"
          value={language ?? "inherit"}
          onChange={(value) =>
            setLanguage(value === "en" || value === "ru" ? value : null)
          }
        />
        <SelectField
          isDisabled={busy}
          label={settings("suggestPersonalLessonsAfterScratch")}
          options={[
            { value: "on", label: settings("brainEnabledOn") },
            { value: "off", label: settings("brainEnabledOff") },
          ]}
          size="sm"
          value={suggest ? "on" : "off"}
          onChange={(value) => setSuggest(value === "on")}
        />
      </div>
      <Button
        className="mt-3"
        isDisabled={
          busy || (suggest === saved.suggest && language === saved.language)
        }
        size="sm"
        type="button"
        variant="secondary"
        onPress={() => void save()}
      >
        {memory("memorySave")}
      </Button>
      {error && (
        <p className="text-sm text-danger" role="alert">
          {t("workspace.saveError")}
        </p>
      )}
    </details>
  );
}
