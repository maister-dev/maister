"use client";

import type { FieldRecipeProps } from "@/components/ui/primitives";
import type { ReactElement } from "react";

import {
  FieldError,
  Input,
  Label,
  SearchField as HeroUISearchField,
  TextArea,
  TextField as HeroUITextField,
} from "@heroui/react";

import { fieldRecipe } from "@/components/ui/primitives";

const LABEL_CLASS =
  "font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute";
const ERROR_CLASS = "font-mono text-[10.5px] text-danger";

interface SharedFieldProps {
  label?: string;
  "aria-label"?: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  invalid?: boolean;
  isInvalid?: boolean;
  errorMessage?: string | null;
  disabled?: boolean;
  isDisabled?: boolean;
  required?: boolean;
  isRequired?: boolean;
  readOnly?: boolean;
  autoComplete?: string;
  spellCheck?: boolean;
  size?: NonNullable<FieldRecipeProps["size"]>;
  surface?: NonNullable<FieldRecipeProps["surface"]>;
  font?: NonNullable<FieldRecipeProps["font"]>;
  className?: string;
  inputClassName?: string;
  testId?: string;
}

export interface TextFieldProps extends SharedFieldProps {
  type?: "text" | "email" | "password" | "url" | "number" | "search";
  list?: string;
  minLength?: number;
  maxLength?: number;
}

export function TextField({
  "aria-label": ariaLabel,
  autoComplete,
  className,
  defaultValue,
  disabled,
  errorMessage,
  font = "mono",
  inputClassName,
  invalid,
  isDisabled,
  isInvalid,
  isRequired,
  label,
  list,
  maxLength,
  minLength,
  name,
  onChange,
  placeholder,
  readOnly,
  required,
  size = "md",
  spellCheck,
  surface = "paper",
  testId,
  type = "text",
  value,
}: TextFieldProps): ReactElement {
  const effectiveInvalid = Boolean(invalid || isInvalid);
  const effectiveDisabled = Boolean(disabled || isDisabled);
  const effectiveRequired = Boolean(required || isRequired);

  return (
    <HeroUITextField
      aria-label={label ? undefined : ariaLabel}
      className={
        className ? `flex flex-col gap-1 ${className}` : "flex flex-col gap-1"
      }
      data-testid={testId}
      defaultValue={defaultValue}
      isDisabled={effectiveDisabled}
      isInvalid={effectiveInvalid}
      isReadOnly={readOnly}
      isRequired={effectiveRequired}
      name={name}
      type={type}
      value={value}
      onChange={onChange}
    >
      {label ? <Label className={LABEL_CLASS}>{label}</Label> : null}
      <Input
        aria-invalid={effectiveInvalid ? true : undefined}
        aria-label={ariaLabel}
        autoComplete={autoComplete}
        className={fieldRecipe({
          className: inputClassName,
          font,
          size,
          surface,
          tone: effectiveInvalid ? "invalid" : "default",
        })}
        list={list}
        maxLength={maxLength}
        minLength={minLength}
        placeholder={placeholder}
        spellCheck={spellCheck}
      />
      {errorMessage ? (
        <FieldError className={ERROR_CLASS}>{errorMessage}</FieldError>
      ) : null}
    </HeroUITextField>
  );
}

export interface SearchFieldProps extends SharedFieldProps {
  clearLabel?: string;
  onClear?: () => void;
  onSubmit?: (value: string) => void;
}

export function SearchField({
  "aria-label": ariaLabel,
  className,
  clearLabel,
  defaultValue,
  disabled,
  errorMessage,
  font = "sans",
  inputClassName,
  invalid,
  isDisabled,
  isInvalid,
  label,
  name,
  onChange,
  onClear,
  onSubmit,
  placeholder,
  readOnly,
  size = "md",
  surface = "paper",
  testId,
  value,
}: SearchFieldProps): ReactElement {
  const effectiveInvalid = Boolean(invalid || isInvalid);
  const effectiveDisabled = Boolean(disabled || isDisabled);

  return (
    <HeroUISearchField
      aria-label={label ? undefined : ariaLabel}
      className={
        className ? `flex flex-col gap-1 ${className}` : "flex flex-col gap-1"
      }
      data-testid={testId}
      defaultValue={defaultValue}
      isDisabled={effectiveDisabled}
      isInvalid={effectiveInvalid}
      isReadOnly={readOnly}
      name={name}
      value={value}
      onChange={onChange}
      onClear={onClear}
      onSubmit={onSubmit}
    >
      {label ? <Label className={LABEL_CLASS}>{label}</Label> : null}
      <HeroUISearchField.Group
        className={fieldRecipe({
          className:
            "flex items-center gap-1.5 px-2.5 focus-within:border-amber focus-within:shadow-[0_0_0_3px_var(--amber-soft)]",
          font,
          size,
          surface,
          tone: effectiveInvalid ? "invalid" : "default",
        })}
      >
        <HeroUISearchField.SearchIcon className="h-3.5 w-3.5 shrink-0 text-mute" />
        <HeroUISearchField.Input
          aria-invalid={effectiveInvalid ? true : undefined}
          aria-label={ariaLabel}
          className={
            inputClassName
              ? `min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-mute ${inputClassName}`
              : "min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-mute"
          }
          placeholder={placeholder}
        />
        <HeroUISearchField.ClearButton
          aria-label={clearLabel}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-mute hover:bg-ivory hover:text-ink"
        />
      </HeroUISearchField.Group>
      {errorMessage ? (
        <FieldError className={ERROR_CLASS}>{errorMessage}</FieldError>
      ) : null}
    </HeroUISearchField>
  );
}

export interface TextareaFieldProps extends SharedFieldProps {
  rows?: number;
  maxLength?: number;
}

export function TextareaField({
  "aria-label": ariaLabel,
  className,
  defaultValue,
  disabled,
  errorMessage,
  font = "mono",
  inputClassName,
  invalid,
  isDisabled,
  isInvalid,
  isRequired,
  label,
  maxLength,
  name,
  onChange,
  placeholder,
  readOnly,
  required,
  rows = 3,
  size = "md",
  spellCheck,
  surface = "paper",
  testId,
  value,
}: TextareaFieldProps): ReactElement {
  const effectiveInvalid = Boolean(invalid || isInvalid);
  const effectiveDisabled = Boolean(disabled || isDisabled);
  const effectiveRequired = Boolean(required || isRequired);

  return (
    <HeroUITextField
      aria-label={label ? undefined : ariaLabel}
      className={
        className ? `flex flex-col gap-1 ${className}` : "flex flex-col gap-1"
      }
      data-testid={testId}
      defaultValue={defaultValue}
      isDisabled={effectiveDisabled}
      isInvalid={effectiveInvalid}
      isReadOnly={readOnly}
      isRequired={effectiveRequired}
      name={name}
      value={value}
      onChange={onChange}
    >
      {label ? <Label className={LABEL_CLASS}>{label}</Label> : null}
      <TextArea
        aria-invalid={effectiveInvalid ? true : undefined}
        aria-label={ariaLabel}
        className={fieldRecipe({
          className: inputClassName,
          font,
          multiline: true,
          size,
          surface,
          tone: effectiveInvalid ? "invalid" : "default",
        })}
        maxLength={maxLength}
        placeholder={placeholder}
        rows={rows}
        spellCheck={spellCheck}
      />
      {errorMessage ? (
        <FieldError className={ERROR_CLASS}>{errorMessage}</FieldError>
      ) : null}
    </HeroUITextField>
  );
}
