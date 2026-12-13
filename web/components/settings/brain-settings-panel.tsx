"use client";

import type { MemoryAuthoringSettings } from "@/lib/memory-authoring/settings";
import type { BrainSettings } from "@/lib/brain/settings";
import type { ReactElement } from "react";

import { CheckIcon } from "@heroicons/react/24/outline";
import { useState } from "react";
import { useTranslations } from "next-intl";

import { MemoryAuthoringSettingsPanel } from "./memory-authoring-settings";

import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { PanelSection } from "@/components/settings/panel-section";

type Props = { settings: BrainSettings; authoring?: MemoryAuthoringSettings };

// API keys are references to env vars, never secrets; values resolve from
// process.env server-side at provider call time. An empty field clears the column
// (null); a dimension must be a positive integer (else the PATCH returns CONFIG,
// surfaced inline).
type FormState = {
  ambientMemoryEnabled: boolean;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingDimensions: string;
  embeddingApiKeyRef: string;
  distillBaseUrl: string;
  distillModel: string;
  distillApiKeyRef: string;
};

type FieldSpec = {
  key: Exclude<keyof FormState, "ambientMemoryEnabled">;
  label: string;
  placeholder?: string;
  numeric?: boolean;
};

function toForm(s: BrainSettings): FormState {
  return {
    ambientMemoryEnabled: s.ambientMemoryEnabled ?? true,
    embeddingBaseUrl: s.embeddingBaseUrl ?? "",
    embeddingModel: s.embeddingModel ?? "",
    embeddingDimensions:
      s.embeddingDimensions != null ? String(s.embeddingDimensions) : "",
    embeddingApiKeyRef: s.embeddingApiKeyRef ?? "",
    distillBaseUrl: s.distillBaseUrl ?? "",
    distillModel: s.distillModel ?? "",
    distillApiKeyRef: s.distillApiKeyRef ?? "",
  };
}

function formKey(f: FormState): string {
  return [
    f.ambientMemoryEnabled,
    f.embeddingBaseUrl.trim(),
    f.embeddingModel.trim(),
    f.embeddingDimensions.trim(),
    f.embeddingApiKeyRef.trim(),
    f.distillBaseUrl.trim(),
    f.distillModel.trim(),
    f.distillApiKeyRef.trim(),
  ].join("|");
}

// Empty string → null (clear the column); otherwise the trimmed value. Returns
// "invalid" when dimensions is present but not a positive integer.
function toPatch(f: FormState): Record<string, unknown> | "invalid" {
  const dims = f.embeddingDimensions.trim();
  let embeddingDimensions: number | null = null;

  if (dims !== "") {
    const parsed = Number.parseInt(dims, 10);

    if (!Number.isFinite(parsed) || parsed < 1) return "invalid";

    embeddingDimensions = parsed;
  }

  const orNull = (v: string): string | null =>
    v.trim() === "" ? null : v.trim();

  return {
    ambientMemoryEnabled: f.ambientMemoryEnabled,
    embeddingBaseUrl: orNull(f.embeddingBaseUrl),
    embeddingModel: orNull(f.embeddingModel),
    embeddingDimensions,
    embeddingApiKeyRef: orNull(f.embeddingApiKeyRef),
    distillBaseUrl: orNull(f.distillBaseUrl),
    distillModel: orNull(f.distillModel),
    distillApiKeyRef: orNull(f.distillApiKeyRef),
  };
}

async function patchJson(url: string, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;

    throw new Error(payload?.message ?? `request failed: ${response.status}`);
  }
}

// Admin-only platform Project-Brain embedding + distillation provider config.
// A model OR dimension change is a non-destructive reindex generation server-side
// (new expression index + queued reindex jobs), never a schema migration.
export function BrainSettingsPanel({
  settings,
  authoring,
}: Props): ReactElement {
  const t = useTranslations("settings");
  const [form, setForm] = useState<FormState>(toForm(settings));
  const [savedKey, setSavedKey] = useState(formKey(toForm(settings)));
  const [pending, setPending] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = formKey(form) !== savedKey;

  function edit(patch: Partial<FormState>): void {
    setShowSaved(false);
    setForm((prev) => ({ ...prev, ...patch }));
  }

  async function save(): Promise<void> {
    const patch = toPatch(form);

    if (patch === "invalid") {
      setError(t("brainDimensionsInvalid"));

      return;
    }

    setPending(true);
    setError(null);

    try {
      await patchJson("/api/admin/brain-settings", patch);
      setSavedKey(formKey(form));
      setShowSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  const embeddingFields: FieldSpec[] = [
    {
      key: "embeddingBaseUrl",
      label: t("brainBaseUrl"),
      placeholder: "https://api.openai.com/v1",
    },
    {
      key: "embeddingModel",
      label: t("brainModel"),
      placeholder: "text-embedding-3-small",
    },
    {
      key: "embeddingDimensions",
      label: t("brainDimensions"),
      placeholder: "1536",
      numeric: true,
    },
    {
      key: "embeddingApiKeyRef",
      label: t("brainApiKeyRef"),
      placeholder: "env:EMBEDDING_API_KEY",
    },
  ];

  const distillFields: FieldSpec[] = [
    {
      key: "distillBaseUrl",
      label: t("brainDistillBaseUrl"),
      placeholder: "https://api.example.com/v1",
    },
    {
      key: "distillModel",
      label: t("brainDistillModel"),
      placeholder: "provider-chat-model",
    },
    {
      key: "distillApiKeyRef",
      label: t("brainDistillApiKeyRef"),
      placeholder: "env:GLM_API_KEY",
    },
  ];

  function renderField(field: FieldSpec): ReactElement {
    return (
      <div key={field.key} className="flex min-w-[220px] flex-col gap-1.5">
        <span className={FIELD_LABEL_CLASS}>{field.label}</span>
        <TextField
          aria-label={field.label}
          inputMode={field.numeric ? "numeric" : undefined}
          placeholder={field.placeholder}
          size="sm"
          type={field.numeric ? "number" : "text"}
          value={form[field.key]}
          onChange={(nextValue) => edit({ [field.key]: nextValue })}
        />
      </div>
    );
  }

  return (
    <>
      <PanelSection id="brain-settings" title={t("brainTitle")}>
        <p className="m-0 mb-3 font-mono text-[10.5px] leading-[1.5] tracking-[0.02em] text-mute">
          {t("brainHint")}
        </p>
        <div className="grid gap-4">
          <CheckboxField
            disabled={pending}
            isSelected={form.ambientMemoryEnabled}
            onChange={(ambientMemoryEnabled) => edit({ ambientMemoryEnabled })}
          >
            {t("brainAmbientMemoryEnabled")}
          </CheckboxField>
          <div className="grid gap-2">
            <h3 className={FIELD_LABEL_CLASS}>{t("brainEmbeddingSection")}</h3>
            <div className="flex flex-wrap items-end gap-3">
              {embeddingFields.map(renderField)}
            </div>
          </div>

          <div className="grid gap-2">
            <h3 className={FIELD_LABEL_CLASS}>{t("brainDistillSection")}</h3>
            <div className="flex flex-wrap items-end gap-3">
              {distillFields.map(renderField)}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              className="border-line bg-ink text-[13px] font-semibold text-paper"
              isDisabled={pending || !changed}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void save()}
            >
              {pending ? t("saving") : t("save")}
            </Button>
            {showSaved && !changed ? (
              <span
                aria-label={t("brainSaved")}
                className="flex items-center text-emerald-600"
                role="status"
                title={t("brainSaved")}
              >
                <CheckIcon className="h-5 w-5" />
              </span>
            ) : null}
          </div>
        </div>
        {error ? (
          <p
            className="m-0 mt-2 text-[12px] leading-[1.45] text-red-700"
            role="alert"
          >
            {error}
          </p>
        ) : null}
      </PanelSection>
      {authoring ? <MemoryAuthoringSettingsPanel initial={authoring} /> : null}
    </>
  );
}
