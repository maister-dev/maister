"use client";

import type { CompletionSettings } from "@/lib/auto-promotion/completion-policy";
import type { z } from "zod";

import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";

import { TextField, TextareaField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import {
  completionRisk,
  DEFAULT_COMPLETION_LIMITS,
  projectCompletionPatchSchema,
} from "@/lib/auto-promotion/completion-policy";

type Risk = z.infer<typeof completionRisk>;

export function AutonomousCompletionSettings({
  slug,
  revision,
  settings,
}: {
  slug: string;
  revision: number;
  settings: CompletionSettings | null;
}) {
  const t = useTranslations("completionSettings");
  const [currentRevision, setRevision] = useState(revision);
  const [enabled, setEnabled] = useState(settings?.enabled ?? false);
  const [risk, setRisk] = useState<Risk>(
    settings?.riskMax ?? DEFAULT_COMPLETION_LIMITS.riskMax,
  );
  const [confidence, setConfidence] = useState(
    String(settings?.confidenceMin ?? DEFAULT_COMPLETION_LIMITS.confidenceMin),
  );
  const [files, setFiles] = useState(
    String(
      settings?.changedFilesMax ?? DEFAULT_COMPLETION_LIMITS.changedFilesMax,
    ),
  );
  const [lines, setLines] = useState(
    String(
      settings?.changedLinesMax ?? DEFAULT_COMPLETION_LIMITS.changedLinesMax,
    ),
  );
  const [sources, setSources] = useState(
    settings?.approvedCiSources?.join("\n") ?? "",
  );
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<
    "saved" | "invalid" | "conflict" | "failed" | null
  >(null);

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const approvedCiSources = sources
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const patch = projectCompletionPatchSchema.safeParse({
      enabled,
      expectedRevision: currentRevision,
      riskMax: risk,
      confidenceMin: Number(confidence),
      changedFilesMax: Number(files),
      changedLinesMax: Number(lines),
      ...(approvedCiSources.length ? { approvedCiSources } : {}),
    });

    if (!patch.success || (enabled && approvedCiSources.length === 0)) {
      setStatus("invalid");

      return;
    }
    setSaving(true);

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/settings`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ autonomousCompletion: patch.data }),
        },
      );

      if (!response.ok) {
        setStatus(response.status === 409 ? "conflict" : "failed");

        return;
      }
      const result = (await response.json()) as {
        autonomousCompletion: { revision: number };
      };

      setRevision(result.autonomousCompletion.revision);
      setStatus("saved");
    } catch {
      setStatus("failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="grid gap-3 rounded-lg border border-line bg-paper p-4 text-sm"
      onSubmit={(event) => {
        void save(event);
      }}
    >
      <h3 className="font-semibold">{t("projectTitle")}</h3>
      <CheckboxField
        isSelected={enabled}
        onChange={(nextValue) => setEnabled(nextValue)}
      >
        {t("enabled")}
      </CheckboxField>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          label={t("riskMax")}
          options={[
            ...completionRisk.options.map((value) => ({
              value: String(value),
              label: t(`risk.${value}`),
            })),
          ]}
          size="sm"
          value={risk}
          onChange={(nextValue) => setRisk(completionRisk.parse(nextValue))}
        />
        <TextField
          required
          label={t("confidenceMin")}
          max="1"
          min="0"
          size="sm"
          step={0.01}
          type="number"
          value={confidence}
          onChange={(nextValue) => setConfidence(nextValue)}
        />
        <TextField
          required
          label={t("changedFilesMax")}
          min="1"
          size="sm"
          type="number"
          value={files}
          onChange={(nextValue) => setFiles(nextValue)}
        />
        <TextField
          required
          label={t("changedLinesMax")}
          min="1"
          size="sm"
          type="number"
          value={lines}
          onChange={(nextValue) => setLines(nextValue)}
        />
      </div>
      <TextareaField
        description={t("sourceHelp")}
        label={t("sources")}
        rows={3}
        size="sm"
        value={sources}
        onChange={setSources}
      />
      <div className="flex items-center gap-2">
        <Button disabled={saving} size="sm" type="submit" variant="secondary">
          {t("save")}
        </Button>
        {status ? <p role="status">{t(`status.${status}`)}</p> : null}
      </div>
    </form>
  );
}
