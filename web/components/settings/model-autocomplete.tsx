"use client";

import type { ReactElement } from "react";

import { useTranslations } from "next-intl";
import { Spinner } from "@heroui/react";

import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";

export type ModelGroup = {
  source: string;
  label: string;
  status: "ok" | "skipped" | "error";
  reason?: string;
  models: { id: string; displayName?: string }[];
};

export type ModelAutocompleteProps = {
  value: string;
  onValueChange: (v: string) => void;
  groups: ModelGroup[];
  loading: boolean;
  error: boolean;
  unknownModel: boolean;
  onRefresh: () => void;
  label: string;
};

// Localized origin-badge labels (EN/RU catalogs both ship them); the server's
// EN `label` stays the fallback for sources this build does not know yet.
const SOURCE_LABEL_KEYS: Record<string, string> = {
  acp_probe: "agent",
  provider_api: "provider",
  curated: "curated",
  agent_observed: "observed",
  preset: "preset",
};

// Model field = a free-text input (any model id is always valid — unknown is an
// advisory hint, never a validation error) PLUS discovery-backed suggestions
// rendered as grouped, origin-badged suggestions that fill the input on click.
export function ModelAutocomplete({
  value,
  onValueChange,
  groups,
  loading,
  error,
  unknownModel,
  onRefresh,
  label,
}: ModelAutocompleteProps): ReactElement {
  const t = useTranslations("settings");
  const visibleGroups = groups.filter((group) => group.models.length > 0);
  const badgeLabel = (group: ModelGroup): string => {
    const key = SOURCE_LABEL_KEYS[group.source];

    return key ? t(`modelSuggestions.sources.${key}`) : group.label;
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className={FIELD_LABEL_CLASS}>{label}</span>
        <Button
          aria-label={t("modelSuggestions.refresh")}
          disabled={loading}
          size="sm"
          type="button"
          variant="ghost"
          onClick={onRefresh}
        >
          {t("modelSuggestions.refresh")}
        </Button>
      </div>

      <TextField
        aria-label={label}
        autoComplete="off"
        size="sm"
        spellCheck={false}
        type="text"
        value={value}
        onChange={(nextValue) => onValueChange(nextValue)}
      />

      {unknownModel ? (
        <span className="font-mono text-[10.5px] text-mute">
          {t("modelSuggestions.unknownModelHint")}
        </span>
      ) : null}

      {error ? (
        <span className="font-mono text-[10.5px] text-danger">
          {t("modelSuggestions.error")}
        </span>
      ) : null}

      <div className="flex flex-col gap-1.5" data-slot="model-suggestions">
        {loading ? (
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] text-mute">
            <Spinner className="h-3 w-3" />
            {t("modelSuggestions.loading")}
          </span>
        ) : visibleGroups.length === 0 ? (
          <span className="font-mono text-[10.5px] text-mute">
            {t("modelSuggestions.empty")}
          </span>
        ) : (
          visibleGroups.map((group) => (
            <div key={group.source} className="flex flex-col gap-1">
              <StatusChip
                className="self-start font-mono text-[9px] uppercase tracking-[0.08em]"
                size="sm"
                tone="neutral"
              >
                {badgeLabel(group)}
              </StatusChip>
              <div className="flex flex-wrap gap-1.5">
                {group.models.map((model) => (
                  <Button
                    key={`${group.source}:${model.id}`}
                    size="sm"
                    title={model.displayName ?? model.id}
                    type="button"
                    variant="secondary"
                    onClick={() => onValueChange(model.id)}
                  >
                    {model.displayName
                      ? `${model.id} · ${model.displayName}`
                      : model.id}
                  </Button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
