"use client";

import type { FieldRecipeProps } from "@/components/ui/primitives";
import type {
  FocusEventHandler,
  InputHTMLAttributes,
  KeyboardEventHandler,
  MouseEventHandler,
  ReactElement,
  ReactNode,
  Ref,
} from "react";

import {
  Description,
  FieldError,
  Input,
  Label,
  SearchField as HeroUISearchField,
  TextArea,
  TextField as HeroUITextField,
} from "@heroui/react";
import clsx from "clsx";

import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";

const ERROR_CLASS = "font-mono text-[10.5px] text-danger";
const DESCRIPTION_CLASS = "font-mono text-[10.5px] leading-4 text-mute";

interface SharedFieldProps {
  id?: string;
  label?: string;
  description?: string | null;
  "aria-describedby"?: string;
  "aria-label"?: string;
  name?: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  onBlur?: FocusEventHandler<HTMLElement>;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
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
  inputTestId?: string;
}

export interface TextFieldProps extends SharedFieldProps {
  autoCapitalize?: InputHTMLAttributes<HTMLInputElement>["autoCapitalize"];
  pattern?: InputHTMLAttributes<HTMLInputElement>["pattern"];
  type?:
    | "text"
    | "email"
    | "password"
    | "url"
    | "number"
    | "search"
    | "date"
    | "time"
    | "datetime-local";
  list?: string;
  minLength?: number;
  maxLength?: number;
  min?: InputHTMLAttributes<HTMLInputElement>["min"];
  max?: InputHTMLAttributes<HTMLInputElement>["max"];
  step?: number;
  inputMode?: InputHTMLAttributes<HTMLInputElement>["inputMode"];
  inputRef?: Ref<HTMLInputElement>;
  onFocus?: FocusEventHandler<HTMLInputElement>;
  autoFocus?: boolean;
  startContent?: ReactNode;
  endContent?: ReactNode;
}

export function TextField({
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
  autoCapitalize,
  autoComplete,
  autoFocus,
  className,
  defaultValue,
  description,
  disabled,
  endContent,
  errorMessage,
  font = "mono",
  id,
  inputClassName,
  inputMode,
  inputRef,
  inputTestId,
  invalid,
  isDisabled,
  isInvalid,
  isRequired,
  label,
  list,
  max,
  maxLength,
  min,
  minLength,
  name,
  onBlur,
  onChange,
  onFocus,
  onKeyDown,
  pattern,
  placeholder,
  readOnly,
  required,
  size = "md",
  spellCheck,
  startContent,
  step,
  surface = "paper",
  testId,
  type = "text",
  value,
}: TextFieldProps): ReactElement {
  const effectiveInvalid = Boolean(invalid || isInvalid || errorMessage);
  const effectiveDisabled = Boolean(disabled || isDisabled);
  const effectiveRequired = Boolean(required || isRequired);
  const tone = effectiveInvalid ? "invalid" : "default";
  const hasAdornments = startContent != null || endContent != null;
  const input = (
    <Input
      ref={inputRef}
      aria-label={label ? undefined : ariaLabel}
      autoCapitalize={autoCapitalize}
      autoComplete={autoComplete}
      className={
        hasAdornments
          ? clsx(
              "min-w-0 flex-1 border-0 bg-transparent p-0 font-[inherit] text-[inherit] text-ink shadow-none outline-none ring-0 ring-offset-0 placeholder:text-mute hover:bg-transparent focus:bg-transparent focus:shadow-none focus:ring-0 focus-visible:ring-0 data-[invalid=true]:bg-transparent data-[invalid=true]:shadow-none data-[invalid=true]:outline-none data-[invalid=true]:ring-offset-0",
              inputClassName,
            )
          : fieldRecipe({
              className: inputClassName,
              font,
              size,
              surface,
              tone,
            })
      }
      inputMode={inputMode}
      data-testid={inputTestId}
      list={list}
      max={max}
      maxLength={maxLength}
      min={min}
      minLength={minLength}
      pattern={pattern}
      placeholder={placeholder}
      spellCheck={spellCheck}
      step={step}
      onFocus={onFocus}
    />
  );

  return (
    <HeroUITextField
      aria-describedby={describedBy}
      aria-label={label ? undefined : ariaLabel}
      // eslint-disable-next-line jsx-a11y-x/no-autofocus -- Focus is opt-in for user-opened editors.
      autoFocus={autoFocus}
      className={
        className
          ? `flex min-w-0 flex-col gap-1 ${className}`
          : "flex min-w-0 flex-col gap-1"
      }
      data-testid={testId}
      defaultValue={defaultValue}
      id={id}
      isDisabled={effectiveDisabled}
      isInvalid={effectiveInvalid}
      isReadOnly={readOnly}
      isRequired={effectiveRequired}
      name={name}
      type={type}
      value={value}
      onBlur={onBlur}
      onChange={onChange}
      onKeyDown={onKeyDown}
    >
      {label ? <Label className={FIELD_LABEL_CLASS}>{label}</Label> : null}
      {hasAdornments ? (
        <div
          className={fieldRecipe({
            className: clsx(
              "flex items-center gap-1.5 focus-within:ring-0",
              effectiveInvalid
                ? "focus-within:border-danger focus-within:shadow-[0_0_0_3px_var(--danger-soft)]"
                : "focus-within:border-amber focus-within:shadow-[0_0_0_3px_var(--amber-soft)]",
            ),
            font,
            size,
            surface,
            tone,
          })}
        >
          {startContent}
          {input}
          {endContent}
        </div>
      ) : (
        input
      )}
      {description ? (
        <Description className={DESCRIPTION_CLASS}>{description}</Description>
      ) : null}
      {errorMessage ? (
        <FieldError className={ERROR_CLASS}>
          <span role="alert">{errorMessage}</span>
        </FieldError>
      ) : null}
    </HeroUITextField>
  );
}

export interface SearchFieldProps extends SharedFieldProps {
  maxLength?: number;
  clearLabel?: string;
  onClear?: () => void;
  onSubmit?: (value: string) => void;
}

export function SearchField({
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
  autoComplete,
  className,
  clearLabel,
  defaultValue,
  description,
  disabled,
  errorMessage,
  font = "sans",
  id,
  inputClassName,
  invalid,
  isDisabled,
  isInvalid,
  isRequired,
  label,
  maxLength,
  name,
  onBlur,
  onChange,
  onClear,
  onKeyDown,
  onSubmit,
  placeholder,
  readOnly,
  required,
  size = "md",
  spellCheck,
  surface = "paper",
  testId,
  value,
}: SearchFieldProps): ReactElement {
  const effectiveInvalid = Boolean(invalid || isInvalid || errorMessage);
  const effectiveDisabled = Boolean(disabled || isDisabled);
  const effectiveRequired = Boolean(required || isRequired);

  return (
    <HeroUISearchField
      aria-describedby={describedBy}
      aria-label={label ? undefined : ariaLabel}
      className={
        className
          ? `flex min-w-0 flex-col gap-1 ${className}`
          : "flex min-w-0 flex-col gap-1"
      }
      data-testid={testId}
      defaultValue={defaultValue}
      id={id}
      isDisabled={effectiveDisabled}
      isInvalid={effectiveInvalid}
      isReadOnly={readOnly}
      isRequired={effectiveRequired}
      name={name}
      value={value}
      onBlur={onBlur}
      onChange={onChange}
      onClear={onClear}
      onKeyDown={onKeyDown}
      onSubmit={onSubmit}
    >
      {label ? <Label className={FIELD_LABEL_CLASS}>{label}</Label> : null}
      <HeroUISearchField.Group
        className={fieldRecipe({
          className: effectiveInvalid
            ? "flex items-center gap-1.5 px-2.5 focus-within:border-danger focus-within:shadow-[0_0_0_3px_var(--danger-soft)]"
            : "flex items-center gap-1.5 px-2.5 focus-within:border-amber focus-within:shadow-[0_0_0_3px_var(--amber-soft)]",
          font,
          size,
          surface,
          tone: effectiveInvalid ? "invalid" : "default",
        })}
      >
        <HeroUISearchField.SearchIcon className="ms-0 h-3.5 w-3.5 shrink-0 text-mute" />
        <HeroUISearchField.Input
          aria-label={label ? undefined : ariaLabel}
          autoComplete={autoComplete}
          className={
            inputClassName
              ? `min-w-0 flex-1 bg-transparent p-0 ps-0 pe-0 text-[inherit] text-ink outline-none placeholder:text-mute ${inputClassName}`
              : "min-w-0 flex-1 bg-transparent p-0 ps-0 pe-0 text-[inherit] text-ink outline-none placeholder:text-mute"
          }
          maxLength={maxLength}
          placeholder={placeholder}
          spellCheck={spellCheck}
        />
        <HeroUISearchField.ClearButton
          aria-label={clearLabel ?? "Clear"}
          className="me-0 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-mute hover:bg-ivory hover:text-ink"
        />
      </HeroUISearchField.Group>
      {description ? (
        <Description className={DESCRIPTION_CLASS}>{description}</Description>
      ) : null}
      {errorMessage ? (
        <FieldError className={ERROR_CLASS}>
          <span role="alert">{errorMessage}</span>
        </FieldError>
      ) : null}
    </HeroUISearchField>
  );
}

export interface TextareaFieldProps extends SharedFieldProps {
  "aria-activedescendant"?: string;
  "aria-autocomplete"?: "none" | "inline" | "list" | "both";
  "aria-controls"?: string;
  onKeyUp?: KeyboardEventHandler<HTMLTextAreaElement>;
  onMouseUp?: MouseEventHandler<HTMLTextAreaElement>;
  rows?: number;
  inputRef?: Ref<HTMLTextAreaElement>;
  maxLength?: number;
}

export function TextareaField({
  "aria-activedescendant": activeDescendant,
  "aria-autocomplete": autocompleteMode,
  "aria-controls": controls,
  "aria-describedby": describedBy,
  "aria-label": ariaLabel,
  autoComplete,
  className,
  defaultValue,
  description,
  disabled,
  errorMessage,
  font = "mono",
  id,
  inputClassName,
  inputRef,
  inputTestId,
  invalid,
  isDisabled,
  isInvalid,
  isRequired,
  label,
  maxLength,
  name,
  onBlur,
  onChange,
  onKeyDown,
  onKeyUp,
  onMouseUp,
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
  const effectiveInvalid = Boolean(invalid || isInvalid || errorMessage);
  const effectiveDisabled = Boolean(disabled || isDisabled);
  const effectiveRequired = Boolean(required || isRequired);

  return (
    <HeroUITextField
      aria-describedby={describedBy}
      aria-label={label ? undefined : ariaLabel}
      className={
        className
          ? `flex min-w-0 flex-col gap-1 ${className}`
          : "flex min-w-0 flex-col gap-1"
      }
      data-testid={testId}
      defaultValue={defaultValue}
      id={id}
      isDisabled={effectiveDisabled}
      isInvalid={effectiveInvalid}
      isReadOnly={readOnly}
      isRequired={effectiveRequired}
      name={name}
      value={value}
      onBlur={onBlur}
      onChange={onChange}
      onKeyDown={onKeyDown}
    >
      {label ? <Label className={FIELD_LABEL_CLASS}>{label}</Label> : null}
      <TextArea
        ref={inputRef}
        aria-activedescendant={activeDescendant}
        aria-autocomplete={autocompleteMode}
        aria-controls={controls}
        aria-label={label ? undefined : ariaLabel}
        autoComplete={autoComplete}
        className={fieldRecipe({
          className: inputClassName,
          font,
          multiline: true,
          size,
          surface,
          tone: effectiveInvalid ? "invalid" : "default",
        })}
        data-testid={inputTestId}
        maxLength={maxLength}
        placeholder={placeholder}
        rows={rows}
        spellCheck={spellCheck}
        onKeyUp={onKeyUp}
        onMouseUp={onMouseUp}
      />
      {description ? (
        <Description className={DESCRIPTION_CLASS}>{description}</Description>
      ) : null}
      {errorMessage ? (
        <FieldError className={ERROR_CLASS}>
          <span role="alert">{errorMessage}</span>
        </FieldError>
      ) : null}
    </HeroUITextField>
  );
}
