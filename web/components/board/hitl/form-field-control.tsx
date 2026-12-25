import type { HitlDecisionControlsLabels } from "@/components/board/hitl/hitl-decision-labels";
import type { HitlFormFieldView } from "@/components/board/hitl/hitl-schema-views";
import type { ReactElement } from "react";

import clsx from "clsx";

import {
  isJsonText,
  normalizeAgentQuestionField,
} from "@/components/board/hitl/hitl-schema-views";
import { Button } from "@/components/ui/button";
import { TextareaField, TextField } from "@/components/ui/text-field";

export function FormFieldControl({
  idPrefix = "hitl-form",
  field,
  value,
  placeholder,
  labels,
  disabled,
  onChange,
}: {
  field: HitlFormFieldView;
  value: string;
  placeholder: string;
  idPrefix?: string;
  labels: Pick<
    HitlDecisionControlsLabels,
    "jsonFieldParsed" | "jsonFieldPlainText"
  >;
  disabled: boolean;
  onChange: (v: string) => void;
}): ReactElement {
  const options = field.options ?? [];
  const fieldLabel = `${field.label ?? field.name}${field.required ? " *" : ""}`;

  return (
    <div className="flex flex-col gap-1.5">
      {field.type === "enum" ? (
        <span
          className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute"
          id={`${idPrefix}-label-${field.name}`}
        >
          {fieldLabel}
        </span>
      ) : null}
      {options.length > 0 ? (
        <div
          aria-labelledby={`${idPrefix}-label-${field.name}`}
          className="flex flex-wrap gap-2"
          role="group"
        >
          {options.map((opt) => (
            <Button
              key={opt}
              aria-pressed={value === opt}
              disabled={disabled}
              size="sm"
              type="button"
              variant={value === opt ? "primary" : "secondary"}
              onClick={() =>
                onChange(
                  field.type === "enum" && !field.required && value === opt
                    ? ""
                    : opt,
                )
              }
            >
              {opt}
            </Button>
          ))}
        </div>
      ) : null}
      {field.type === "enum" ? null : field.type === "json" ? (
        <>
          <TextareaField
            disabled={disabled}
            id={`${idPrefix}-field-${field.name}`}
            inputClassName="min-h-20"
            label={fieldLabel}
            placeholder={placeholder}
            value={value}
            onChange={onChange}
          />
          {value.trim().length > 0 ? (
            <p
              className={clsx(
                "font-mono text-[11px]",
                isJsonText(value) ? "text-good" : "text-mute",
              )}
              data-testid={`hitl-form-json-hint-${field.name}`}
              role="status"
            >
              {isJsonText(value)
                ? `✓ ${labels.jsonFieldParsed ?? "Parsed as JSON"}`
                : (labels.jsonFieldPlainText ?? "Stored as plain text")}
            </p>
          ) : null}
        </>
      ) : (
        <TextField
          disabled={disabled}
          font="sans"
          id={`${idPrefix}-field-${field.name}`}
          label={fieldLabel}
          placeholder={placeholder}
          type="text"
          value={value}
          onChange={onChange}
        />
      )}
    </div>
  );
}

export function HitlFormFieldsCard({
  kind,
  formFields,
  formValues,
  disabled,
  compact,
  labels,
  onFormFieldChange,
  onSubmitForm,
}: {
  kind: string;
  formFields: HitlFormFieldView[];
  formValues: Record<string, string>;
  disabled: boolean;
  compact?: boolean;
  labels: HitlDecisionControlsLabels;
  onFormFieldChange: (name: string, value: string) => void;
  onSubmitForm: () => void;
}): ReactElement {
  return (
    <div
      className={clsx("flex flex-col", compact ? "gap-2" : "gap-3")}
      {...(kind === "agent_question"
        ? { "data-testid": "agent-question-response" }
        : {})}
    >
      <p className="text-[12px] text-mute">{labels.formInstructions}</p>
      {formFields.map((field) => (
        <FormFieldControl
          key={field.name}
          disabled={disabled}
          field={normalizeAgentQuestionField(kind, field)}
          labels={labels}
          placeholder={labels.formCustomPlaceholder}
          value={formValues[field.name] ?? ""}
          onChange={(v) => onFormFieldChange(field.name, v)}
        />
      ))}
      <Button
        className="w-max mt-1"
        disabled={disabled}
        size="sm"
        type="button"
        variant="primary"
        onClick={onSubmitForm}
      >
        {labels.submit}
      </Button>
    </div>
  );
}

export function HitlRawJsonCard({
  jsonValue,
  schema,
  disabled,
  compact,
  labels,
  onJsonChange,
  onSubmitJson,
}: {
  jsonValue: string;
  schema: unknown;
  disabled: boolean;
  compact?: boolean;
  labels: HitlDecisionControlsLabels;
  onJsonChange: (v: string) => void;
  onSubmitJson: () => void;
}): ReactElement {
  return (
    <>
      <p className="text-[12px] text-mute">{labels.responseHint}</p>
      <TextareaField
        disabled={disabled}
        id="hitl-json-response"
        inputClassName={compact ? "min-h-[60px]" : "min-h-[120px]"}
        label={labels.responseLabel}
        value={jsonValue}
        onChange={onJsonChange}
      />
      {schema != null ? (
        <details className="text-[11.5px] text-mute">
          <summary className="cursor-pointer font-mono uppercase tracking-[0.06em]">
            {labels.schemaLabel}
          </summary>
          <pre className="mt-2 overflow-auto rounded-lg border border-line-soft bg-ivory p-3 text-[11px] text-ink-2">
            {JSON.stringify(schema, null, 2)}
          </pre>
        </details>
      ) : null}
      <Button
        className="w-max mt-1"
        disabled={disabled}
        size="sm"
        type="button"
        variant="primary"
        onClick={onSubmitJson}
      >
        {labels.submit}
      </Button>
    </>
  );
}
