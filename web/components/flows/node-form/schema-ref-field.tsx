"use client";

import type { FormSchemaBuilderLabels } from "@/components/flows/artifact-editors/form-schema-builder";
import type { ReactElement } from "react";

import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { FormSchemaBuilder } from "@/components/flows/artifact-editors/form-schema-builder";
import { ReferenceCombobox } from "@/components/flows/node-form/reference-combobox";
import {
  buildSchemaWriteFromRef,
  buildSchemaWriteFromTitle,
} from "@/lib/flows/editor/schema-ref-actions";
import {
  buildSchemaOptions,
  schemaRefToFilePath,
} from "@/lib/flows/editor/reference-sources";

export type SchemaRefFieldLabels = {
  placeholder: string;
  emptyHint: string;
  create: string;
  edit: string;
  paste: string;
  title: string;
  json: string;
  formSchema?: FormSchemaBuilderLabels;
};

export type SchemaRefFile = {
  path: string;
  content: string;
};

export type SchemaRefFieldProps = {
  value: string;
  label: string;
  testid: string;
  labels: SchemaRefFieldLabels;
  readOnly: boolean;
  purpose: "hitl" | "output";
  schemaFiles?: readonly SchemaRefFile[];
  error?: string;
  onChange: (value: string) => void;
  onWriteSchemaFile?: (path: string, content: string) => void;
};

export function SchemaRefField({
  value,
  label,
  testid,
  labels,
  readOnly,
  purpose,
  schemaFiles,
  error,
  onChange,
  onWriteSchemaFile,
}: SchemaRefFieldProps): ReactElement {
  const writable = !readOnly && schemaFiles !== undefined && onWriteSchemaFile;
  const selectedContent =
    schemaFiles?.find((file) => file.path === schemaRefToFilePath(value))
      ?.content ?? "";
  const [titleDraft, setTitleDraft] = useState("");
  const [jsonDraft, setJsonDraft] = useState(selectedContent);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const options = useMemo(
    () => buildSchemaOptions(schemaFiles ?? []),
    [schemaFiles],
  );

  const [draftSource, setDraftSource] = useState(selectedContent);

  if (draftSource !== selectedContent) {
    setDraftSource(selectedContent);
    setJsonDraft(selectedContent);
  }

  function writeCreate(): void {
    if (!schemaFiles || !onWriteSchemaFile) return;

    const result = buildSchemaWriteFromTitle(
      titleDraft,
      schemaFiles.map((file) => file.path),
      jsonDraft,
      purpose,
    );

    if (!result.ok) {
      setInlineError(result.error);

      return;
    }

    onWriteSchemaFile(result.path, result.content);
    onChange(result.ref);
    setInlineError(null);
  }

  function writeEdit(): void {
    if (!onWriteSchemaFile) return;

    const result = buildSchemaWriteFromRef(value, jsonDraft, purpose);

    if (!result.ok) {
      setInlineError(result.error);

      return;
    }

    onWriteSchemaFile(result.path, result.content);
    onChange(result.ref);
    setInlineError(null);
  }

  return (
    <div className="grid gap-2" data-testid={`${testid}-field`}>
      <ReferenceCombobox
        emptyHint={labels.emptyHint}
        groups={[{ label: "Schemas", kind: "schema", options }]}
        label={label}
        placeholder={labels.placeholder}
        readOnly={readOnly}
        testid={testid}
        value={value}
        onInputValue={onChange}
        onSelect={(nextValue) => onChange(nextValue)}
        onUnknownKindChange={() => undefined}
      />

      {writable ? (
        <div className="grid gap-2">
          <TextField
            label={labels.title}
            size="sm"
            testId={`${testid}-title`}
            type="text"
            value={titleDraft}
            onChange={(nextValue) => setTitleDraft(nextValue)}
          />
          <TextareaField
            label={labels.json}
            size="sm"
            testId={`${testid}-json`}
            value={jsonDraft}
            onChange={(nextValue) => setJsonDraft(nextValue)}
          />
          <div className="flex flex-wrap gap-1">
            <Button
              data-testid={`${testid}-create`}
              size="sm"
              type="button"
              variant="secondary"
              onClick={writeCreate}
            >
              {labels.create}
            </Button>
            <Button
              data-testid={`${testid}-edit`}
              size="sm"
              type="button"
              variant="secondary"
              onClick={writeEdit}
            >
              {labels.edit}
            </Button>
            <Button
              data-testid={`${testid}-paste`}
              size="sm"
              type="button"
              variant="secondary"
              onClick={writeCreate}
            >
              {labels.paste}
            </Button>
          </div>
          {labels.formSchema ? (
            <FormSchemaBuilder
              content={jsonDraft}
              labels={labels.formSchema}
              readOnly={readOnly}
              onChange={setJsonDraft}
            />
          ) : null}
        </div>
      ) : null}

      {error || inlineError ? (
        <p className="font-mono text-[11px] text-danger" role="alert">
          {error ?? inlineError}
        </p>
      ) : null}
    </div>
  );
}
