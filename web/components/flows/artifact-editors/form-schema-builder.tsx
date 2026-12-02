"use client";

import type { HitlDecisionControlsLabels } from "@/components/board/hitl-decision-controls";
import type { FormSchema } from "@/lib/config.schema";
import type {
  FieldPath,
  FormSchemaField,
  FormSchemaFieldType,
} from "@/lib/flows/editor/form-schema-edit";
import type { ReactElement } from "react";

import { useState } from "react";

import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { HitlDecisionControls } from "@/components/board/hitl-decision-controls";
import { CodeEditor } from "@/components/flows/code-editor";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import {
  FORM_FIELD_TYPES,
  applyFieldEdit,
  parseHitlSchemaJson,
  serializeFormSchema,
} from "@/lib/flows/editor/form-schema-edit";

export interface FormSchemaBuilderLabels {
  builderTab: string;
  jsonTab: string;
  previewHeading: string;
  fieldName: string;
  fieldLabel: string;
  fieldType: string;
  fieldRequired: string;
  fieldOptions: string;
  addField: string;
  addNestedField: string;
  removeField: string;
  moveUp: string;
  moveDown: string;
  invalidJson: string;
  noFields: string;
  type: Record<FormSchemaFieldType, string>;
  preview: HitlDecisionControlsLabels;
}

export interface FormSchemaBuilderProps {
  content: string;
  readOnly?: boolean;
  labels: FormSchemaBuilderLabels;
  onChange: (next: string) => void;
}

const NOOP = (): void => {};
const NOOP_STR = (_v: string): void => {};
const NOOP_FIELD = (_n: string, _v: string): void => {};

function FieldRow({
  field,
  path,
  isFirst,
  isLast,
  disabled,
  labels,
  onEdit,
}: {
  field: FormSchemaField;
  path: FieldPath;
  isFirst: boolean;
  isLast: boolean;
  disabled: boolean;
  labels: FormSchemaBuilderLabels;
  onEdit: (edit: Parameters<typeof applyFieldEdit>[1]) => void;
}): ReactElement {
  const index = path[path.length - 1];
  const options = field.options ?? [];

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-line-soft bg-ivory p-3"
      data-testid={`form-schema-field-${index}`}
    >
      <div className="flex flex-wrap items-end gap-3">
        <TextField
          disabled={disabled}
          label={labels.fieldName}
          size="sm"
          testId={`form-schema-name-${index}`}
          type="text"
          value={field.name}
          onChange={(nextValue) =>
            onEdit({ kind: "update", path, patch: { name: nextValue } })
          }
        />
        <TextField
          disabled={disabled}
          label={labels.fieldLabel}
          size="sm"
          type="text"
          value={field.label ?? ""}
          onChange={(nextValue) =>
            onEdit({ kind: "update", path, patch: { label: nextValue } })
          }
        />
        <SelectField
          disabled={disabled}
          label={labels.fieldType}
          options={[
            ...FORM_FIELD_TYPES.map((t) => ({
              value: String(t),
              label: labels.type[t],
            })),
          ]}
          size="sm"
          value={field.type}
          onChange={(nextValue) =>
            onEdit({
              kind: "update",
              path,
              patch: { type: nextValue as FormSchemaFieldType },
            })
          }
        />
        <CheckboxField
          disabled={disabled}
          isSelected={field.required ?? false}
          onChange={(nextValue) =>
            onEdit({
              kind: "update",
              path,
              patch: { required: nextValue },
            })
          }
        >
          {labels.fieldRequired}
        </CheckboxField>
      </div>

      {field.type === "enum" ? (
        <TextField
          disabled={disabled}
          label={labels.fieldOptions}
          size="sm"
          type="text"
          value={options.join(", ")}
          onChange={(nextValue) =>
            onEdit({
              kind: "update",
              path,
              patch: {
                options: nextValue
                  .split(",")
                  .map((o) => o.trim())
                  .filter((o) => o.length > 0),
              },
            })
          }
        />
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          data-testid={`form-schema-move-up-${index}`}
          disabled={disabled || isFirst}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => onEdit({ kind: "move", path, direction: "up" })}
        >
          {labels.moveUp}
        </Button>
        <Button
          data-testid={`form-schema-move-down-${index}`}
          disabled={disabled || isLast}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => onEdit({ kind: "move", path, direction: "down" })}
        >
          {labels.moveDown}
        </Button>
        {field.type === "object" ? (
          <Button
            disabled={disabled}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onEdit({ kind: "add", path })}
          >
            {labels.addNestedField}
          </Button>
        ) : null}
        <Button
          data-testid={`form-schema-remove-field-${index}`}
          disabled={disabled}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => onEdit({ kind: "remove", path })}
        >
          {labels.removeField}
        </Button>
      </div>

      {field.type === "object" && (field.fields ?? []).length > 0 ? (
        <div className="ml-3 flex flex-col gap-2 border-l border-line pl-3">
          {(field.fields ?? []).map((child, childIdx, arr) => (
            <FieldRow
              key={childIdx}
              disabled={disabled}
              field={child}
              isFirst={childIdx === 0}
              isLast={childIdx === arr.length - 1}
              labels={labels}
              path={[...path, childIdx]}
              onEdit={onEdit}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PreviewPane({
  schema,
  labels,
}: {
  schema: FormSchema;
  labels: FormSchemaBuilderLabels;
}): ReactElement {
  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-line bg-paper p-3"
      data-testid="form-schema-preview"
    >
      <span className={FIELD_LABEL_CLASS}>{labels.previewHeading}</span>
      <HitlDecisionControls
        compact
        disabled
        comments=""
        criticality={null}
        error={null}
        formValues={{}}
        jsonValue=""
        kind="form"
        labels={labels.preview}
        options={[]}
        reviewSchema={null}
        schema={schema}
        onCommentsChange={NOOP_STR}
        onDecision={NOOP_STR}
        onFormFieldChange={NOOP_FIELD}
        onJsonChange={NOOP_STR}
        onOption={NOOP_STR}
        onSendBack={NOOP}
        onSubmitForm={NOOP}
        onSubmitJson={NOOP}
      />
    </div>
  );
}

/**
 * Self-contained editor for a `schemas/*.json` (or `output.result`) form-schema
 * doc. Two synchronized surfaces over the SAME `content` string:
 *  - a structured field builder (add/remove/reorder; name/label/type/required/
 *    options; recursive `object` children) — DISABLED with a banner when the
 *    JSON does not parse against `formSchemaSchema`;
 *  - a raw-JSON CodeMirror editor (always editable, so an invalid doc is
 *    fixable);
 *  - a live, non-interactive preview rendering `HitlDecisionControls`.
 *
 * Every edit (builder or JSON) re-emits the serialized doc through `onChange`.
 * The Coordinator wires `content`/`onChange` into the package files editor; this
 * component owns no persistence.
 */
export function FormSchemaBuilder({
  content,
  readOnly = false,
  labels,
  onChange,
}: FormSchemaBuilderProps): ReactElement {
  // `content` SEEDS the raw buffer once; the buffer is the source of truth
  // thereafter (mirrors CodeEditor's controlled-buffer contract). A parent that
  // swaps to a different document remounts via a per-file key.
  const [raw, setRaw] = useState(content);
  const parsed = parseHitlSchemaJson(raw);
  const legacySchema =
    parsed.ok && "schemaVersion" in parsed.schema ? parsed.schema : null;

  const emit = (text: string): void => {
    setRaw(text);
    onChange(text);
  };

  const handleRawChange = (text: string): void => {
    emit(text);
  };

  const handleEdit = (edit: Parameters<typeof applyFieldEdit>[1]): void => {
    if (!legacySchema) return;
    emit(serializeFormSchema(applyFieldEdit(legacySchema, edit)));
  };

  const fields = legacySchema?.fields ?? [];

  return (
    <div className="flex flex-col gap-4" data-testid="form-schema-builder">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="flex flex-col gap-3">
          {legacySchema ? (
            <>
              {fields.length === 0 ? (
                <p className="text-[12px] text-mute">{labels.noFields}</p>
              ) : (
                fields.map((field, idx, arr) => (
                  <FieldRow
                    key={idx}
                    disabled={readOnly}
                    field={field}
                    isFirst={idx === 0}
                    isLast={idx === arr.length - 1}
                    labels={labels}
                    path={[idx]}
                    onEdit={handleEdit}
                  />
                ))
              )}
              <Button
                data-testid="form-schema-add-field"
                disabled={readOnly}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => handleEdit({ kind: "add", path: [] })}
              >
                {labels.addField}
              </Button>
            </>
          ) : !parsed.ok ? (
            <p
              className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-[12px] font-semibold text-amber"
              data-testid="form-schema-invalid-banner"
              role="alert"
            >
              {labels.invalidJson}
            </p>
          ) : null}
        </div>

        {legacySchema ? (
          <PreviewPane labels={labels} schema={legacySchema} />
        ) : null}
      </div>

      <CodeEditor
        ariaLabel={labels.jsonTab}
        kind="schema"
        readOnly={readOnly}
        value={raw}
        onChange={handleRawChange}
      />
    </div>
  );
}
