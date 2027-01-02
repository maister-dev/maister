"use client";

import type { AgentConfigParam } from "@/lib/agents/definition";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

const FIELD_LABEL =
  "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

export function AttachConfigSection({
  configSchema,
  configValues,
  busy,
  onConfigValueChange,
}: {
  configSchema: readonly AgentConfigParam[];
  configValues: Record<string, unknown>;
  busy: boolean;
  onConfigValueChange: (key: string, value: unknown) => void;
}): ReactElement | null {
  const t = useTranslations("agentsAttach");

  if (configSchema.length === 0) return null;

  return (
    <section className="flex flex-col gap-2.5" data-testid="config-section">
      <span className={FIELD_LABEL}>{t("configuration")}</span>
      {configSchema.map((param) => (
        <ConfigField
          key={param.key}
          disabled={busy}
          param={param}
          value={configValues[param.key]}
          onChange={(value) => onConfigValueChange(param.key, value)}
        />
      ))}
    </section>
  );
}

// (ADR-111) One control per declared config param. The label/description come
// from the agent `.md` (authored, not i18n); the control type follows
// `param.type`. The value flows back up as the right JS type (boolean / number
// / string) so the PATCH body matches the declared schema.
function ConfigField({
  param,
  value,
  disabled,
  onChange,
}: {
  param: AgentConfigParam;
  value: unknown;
  disabled?: boolean;
  onChange: (value: unknown) => void;
}): ReactElement {
  const label = param.label ?? param.key;
  const testId = `config-${param.key}`;

  if (param.type === "boolean") {
    return (
      <div className="flex flex-col gap-1">
        <CheckboxField
          aria-describedby={
            param.description ? `${testId}-description` : undefined
          }
          disabled={disabled}
          isSelected={value === true}
          testId={testId}
          onChange={onChange}
        >
          {label}
        </CheckboxField>
        {param.description ? (
          <span className="text-[11px] text-mute" id={`${testId}-description`}>
            {param.description}
          </span>
        ) : null}
      </div>
    );
  }

  if (param.type === "enum") {
    return (
      <div className="flex flex-col gap-1">
        <SelectField
          aria-describedby={
            param.description ? `${testId}-description` : undefined
          }
          disabled={disabled}
          label={label}
          options={(param.values ?? []).map((option) => ({
            value: option,
            label: option,
          }))}
          testId={testId}
          value={String(value ?? "")}
          onChange={onChange}
        />
        {param.description ? (
          <span className="text-[11px] text-mute" id={`${testId}-description`}>
            {param.description}
          </span>
        ) : null}
      </div>
    );
  }

  const numeric = param.type === "number";

  return (
    <TextField
      description={param.description}
      disabled={disabled}
      label={label}
      testId={testId}
      type={numeric ? "number" : "text"}
      value={String(value ?? "")}
      onChange={(next) =>
        onChange(numeric && next !== "" ? Number(next) : next)
      }
    />
  );
}
