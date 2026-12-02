"use client";

import type { ReactElement } from "react";
import type { StructuredAskQuestion } from "@/lib/structured-ask";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { SearchCombobox } from "@/components/ui/search-combobox";
import { TextareaField, TextField } from "@/components/ui/text-field";

type Option = { id: string; label: string };
type Options = { items: Option[]; nextCursor: string | null };
export type StructuredAskLookup = (
  questionId: string,
  q: string,
  cursor: string | null,
  signal: AbortSignal,
  selectedIds?: readonly string[],
) => Promise<Options>;
type FieldProps = Readonly<{
  question: StructuredAskQuestion;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean;
  lookup?: StructuredAskLookup;
}>;

const INPUT_STYLE =
  "w-full min-w-0 rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-2";

function idList(value: unknown): string[] {
  if (typeof value === "string") return [value];

  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

function LookupField({
  question,
  value,
  onChange,
  disabled,
  lookup,
}: Omit<FieldProps, "question"> & {
  question: Extract<StructuredAskQuestion, { type: "lookup" }>;
}): ReactElement {
  const t = useTranslations("structuredAsk");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [page, setPage] = useState<(Options & { q: string }) | null>(null);
  const [failedQuery, setFailedQuery] = useState<string | null>(null);
  const selected = idList(value);
  const selectionKey = JSON.stringify(selected);
  const [chosen, setChosen] = useState<{ key: string; items: Option[] } | null>(
    null,
  );
  const source = question.source;

  useEffect(() => {
    if (source.kind !== "server" || !lookup || !active || disabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void lookup(question.id, query, cursor, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setFailedQuery(null);
          setPage((current) => ({
            q: query,
            nextCursor: result.nextCursor,
            items:
              cursor && current?.q === query
                ? [
                    ...new Map(
                      [...current.items, ...result.items].map((item) => [
                        item.id,
                        item,
                      ]),
                    ).values(),
                  ]
                : result.items,
          }));
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setFailedQuery(query);
            setPage(null);
          }
        });
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, cursor, disabled, lookup, query, question.id, source.kind]);

  useEffect(() => {
    if (source.kind !== "server" || !lookup || selectionKey === "[]") return;
    const controller = new AbortController();
    const ids = idList(JSON.parse(selectionKey));

    void lookup(question.id, "", null, controller.signal, ids)
      .then(({ items }) => {
        if (!controller.signal.aborted) setChosen({ key: selectionKey, items });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setChosen({ key: selectionKey, items: [] });
      });

    return () => controller.abort();
  }, [lookup, question.id, selectionKey, source.kind]);

  const visible =
    source.kind === "static"
      ? source.options.filter(({ label }) =>
          label.toLowerCase().includes(query.toLowerCase()),
        )
      : page?.q === query
        ? page.items
        : [];
  const choices = visible.filter((option) => !selected.includes(option.id));
  const setSelected = (id: string | null): void => {
    if (!id) return;
    const ids = question.mode === "single" ? [id] : [...selected, id];
    const match = visible.find((item) => item.id === id);

    if (source.kind === "server" && match)
      setChosen({
        key: JSON.stringify(ids),
        items: [...(chosen?.items ?? []), match],
      });
    onChange(question.mode === "single" ? id : ids);
    setQuery("");
    setCursor(null);
  };

  return (
    <div className="grid gap-2">
      <SearchCombobox
        disabled={disabled || (source.kind === "server" && !lookup)}
        emptyLabel={t(
          source.kind === "server" && failedQuery === query
            ? "lookupFailed"
            : "noOptions",
        )}
        items={choices}
        label={question.label}
        placeholder={t("searchOptions")}
        query={query}
        onOpen={() => setActive(true)}
        onQueryChange={(text) => {
          setActive(true);
          setCursor(null);
          setQuery(text);
        }}
        onSelect={setSelected}
      />
      {source.kind === "server" && page?.q === query && page.nextCursor ? (
        <Button
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => setCursor(page.nextCursor)}
        >
          {t("moreOptions")}
        </Button>
      ) : null}
      <div className="flex flex-wrap gap-1">
        {selected.map((id) => {
          const label =
            (source.kind === "static"
              ? source.options
              : chosen?.key === selectionKey
                ? chosen.items
                : visible
            ).find((option) => option.id === id)?.label ?? t("selectedOption");

          return (
            <Button
              key={id}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                const ids = selected.filter((entry) => entry !== id);

                if (chosen?.key === selectionKey)
                  setChosen({
                    key: JSON.stringify(ids),
                    items: chosen.items.filter((item) => item.id !== id),
                  });
                onChange(question.mode === "single" ? undefined : ids);
              }}
            >
              {t("removeSelection", { label })}
            </Button>
          );
        })}
      </div>
      {source.kind === "server" && (!lookup || failedQuery === query) ? (
        <p className="text-sm text-mute" role="status">
          {t("lookupFailed")}
        </p>
      ) : null}
    </div>
  );
}

function RankingField({
  question,
  value,
  onChange,
}: Omit<FieldProps, "question"> & {
  question: Extract<StructuredAskQuestion, { type: "ranking" }>;
}): ReactElement {
  const t = useTranslations("structuredAsk");
  const drag = useRef<string | null>(null);
  const ordered =
    value === undefined ? question.items.map(({ id }) => id) : idList(value);
  const move = (from: number, to: number): void => {
    if (from < 0 || to < 0 || to >= ordered.length || from === to) return;
    const next = [...ordered];
    const [item] = next.splice(from, 1);

    next.splice(to, 0, item);
    onChange(next);
  };

  return (
    <div className="grid gap-2">
      <ol className="grid gap-1">
        {ordered.map((id, index) => {
          const label =
            question.items.find((item) => item.id === id)?.label ??
            t("unavailable");

          return (
            <li
              key={id}
              draggable
              className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-2 py-1 text-sm"
              onDragEnd={() => {
                drag.current = null;
              }}
              onDragOver={(event) => {
                if (drag.current !== null) event.preventDefault();
              }}
              onDragStart={(event) => {
                drag.current = id;
                event.dataTransfer.effectAllowed = "move";
              }}
              onDrop={(event) => {
                event.preventDefault();
                move(ordered.indexOf(drag.current ?? ""), index);
                drag.current = null;
              }}
            >
              <span className="min-w-0 flex-1">{label}</span>
              <Button
                aria-label={t("moveUp", { label })}
                isDisabled={index === 0}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => move(index, index - 1)}
              >
                ↑
              </Button>
              <Button
                aria-label={t("moveDown", { label })}
                isDisabled={index === ordered.length - 1}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => move(index, index + 1)}
              >
                ↓
              </Button>
            </li>
          );
        })}
      </ol>
      {value === undefined ? (
        <Button
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => onChange(ordered)}
        >
          {t("useOrder")}
        </Button>
      ) : null}
    </div>
  );
}

function choiceValue(value: unknown): string | undefined {
  return value &&
    typeof value === "object" &&
    "value" in value &&
    typeof value.value === "string"
    ? value.value
    : undefined;
}
function customText(value: unknown): string | undefined {
  return value &&
    typeof value === "object" &&
    "custom" in value &&
    typeof value.custom === "string"
    ? value.custom
    : undefined;
}

function ChoiceField({
  question,
  value,
  onChange,
  disabled,
}: Omit<FieldProps, "question"> & {
  question: Extract<
    StructuredAskQuestion,
    { type: "single_select" | "multi_select" }
  >;
}): ReactElement {
  const t = useTranslations("structuredAsk");
  const values: unknown[] = Array.isArray(value)
    ? value
    : value === undefined
      ? []
      : [value];
  const custom = values.map(customText).find((text) => text !== undefined);
  const [customOpen, setCustomOpen] = useState(false);
  const multiple = question.type === "multi_select";
  const submitCustom = (text: string): void => {
    const others = values.filter((entry) => customText(entry) === undefined);

    onChange(
      multiple
        ? [...others, ...(text ? [{ custom: text }] : [])]
        : text
          ? { custom: text }
          : undefined,
    );
  };

  return (
    <div className="grid gap-2">
      {question.options.map((option) => {
        const selected = values.some(
          (entry) => choiceValue(entry) === option.value,
        );

        return (
          <Button
            key={option.value}
            aria-pressed={selected}
            className="h-auto w-full justify-start whitespace-normal py-2 text-left"
            type="button"
            variant={selected ? "primary" : "secondary"}
            onClick={() => {
              setCustomOpen(multiple && customOpen);
              onChange(
                multiple
                  ? selected
                    ? values.filter(
                        (entry) => choiceValue(entry) !== option.value,
                      )
                    : [...values, { value: option.value }]
                  : selected
                    ? undefined
                    : { value: option.value },
              );
            }}
          >
            <span className="grid gap-1">
              <span className="font-semibold">
                {option.label}
                {option.recommended ? (
                  <span className="ml-2 text-xs">{t("recommended")}</span>
                ) : null}
              </span>
              {option.description ? <span>{option.description}</span> : null}
              {option.pros?.length ? (
                <span>{t("pros", { list: option.pros.join(", ") })}</span>
              ) : null}
              {option.cons?.length ? (
                <span>{t("cons", { list: option.cons.join(", ") })}</span>
              ) : null}
              {option.consequence ? (
                <span>{t("consequence", { detail: option.consequence })}</span>
              ) : null}
            </span>
          </Button>
        );
      })}
      {question.allowCustom ? (
        <>
          <Button
            aria-expanded={customOpen || custom !== undefined}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => {
              setCustomOpen(!customOpen && custom === undefined);
              if (custom !== undefined) submitCustom("");
            }}
          >
            {t("other")}
          </Button>
          {customOpen || custom !== undefined ? (
            <TextField
              disabled={disabled}
              label={t("other")}
              maxLength={256}
              value={custom ?? ""}
              onChange={submitCustom}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export function StructuredAskField(props: FieldProps): ReactElement {
  const t = useTranslations("structuredAsk");
  const uniqueId = useId();
  const { question: field, onChange, value, disabled } = props;
  const stringValue =
    typeof value === "string" || typeof value === "number" ? String(value) : "";
  const describe = field.description ? uniqueId + "-description" : undefined;
  let control: ReactElement;

  switch (field.type) {
    case "single_select":
    case "multi_select":
      control = <ChoiceField {...props} question={field} />;
      break;
    case "lookup":
      control = <LookupField {...props} question={field} />;
      break;
    case "ranking":
      control = <RankingField {...props} question={field} />;
      break;
    case "boolean":
      control = (
        <div className="flex gap-2">
          {([true, false] as const).map((choice) => (
            <Button
              key={String(choice)}
              aria-pressed={value === choice}
              data-testid={
                "structured-ask-" + field.id + "-" + (choice ? "yes" : "no")
              }
              size="sm"
              type="button"
              variant={value === choice ? "primary" : "secondary"}
              onClick={() => onChange(choice)}
            >
              {choice
                ? (field.trueLabel ?? t("yes"))
                : (field.falseLabel ?? t("no"))}
            </Button>
          ))}
        </div>
      );
      break;
    case "text":
      control = (
        <TextField
          aria-describedby={describe}
          aria-label={field.label}
          disabled={disabled}
          placeholder={field.placeholder}
          value={stringValue}
          onChange={(text) => onChange(text || undefined)}
        />
      );
      break;
    case "textarea":
      control = (
        <TextareaField
          aria-describedby={describe}
          aria-label={field.label}
          disabled={disabled}
          placeholder={field.placeholder}
          value={stringValue}
          onChange={(text) => onChange(text || undefined)}
        />
      );
      break;
    case "range":
    case "number":
      control = (
        <div className="grid gap-1">
          {field.type === "range" ? (
            <input
              aria-label={field.label}
              max={field.max}
              min={field.min}
              step={field.step ?? "any"}
              type="range"
              value={typeof value === "number" ? value : field.min}
              onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
            />
          ) : null}
          <TextField
            aria-describedby={describe}
            aria-label={field.label}
            disabled={disabled}
            endContent={field.unit}
            max={field.max}
            min={field.min}
            step={field.step}
            type="number"
            value={stringValue}
            onChange={(text) =>
              onChange(text === "" ? undefined : Number(text))
            }
          />
        </div>
      );
      break;
    case "date":
    case "time":
    case "datetime":
      control = (
        <input
          aria-describedby={describe}
          aria-label={field.label}
          className={INPUT_STYLE}
          max={field.type === "datetime" ? undefined : field.max}
          min={field.type === "datetime" ? undefined : field.min}
          placeholder={
            field.type === "datetime" ? t("datetimeExample") : undefined
          }
          type={field.type === "datetime" ? "text" : field.type}
          value={stringValue}
          onChange={(event) => onChange(event.currentTarget.value || undefined)}
        />
      );
      break;
  }

  return (
    <fieldset className="grid gap-2" disabled={disabled}>
      <legend
        className={
          field.type === "lookup" ? "sr-only" : "font-medium text-sm text-ink"
        }
      >
        {field.label}
        {field.required ? (
          <span aria-label={t("required")} className="ml-1 text-danger">
            *
          </span>
        ) : null}
      </legend>
      {field.description ? (
        <p className="text-sm text-mute" id={describe}>
          {field.description}
        </p>
      ) : null}
      {control}
      {!field.required && value !== undefined && field.type !== "lookup" ? (
        <Button
          className="justify-self-start"
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => onChange(undefined)}
        >
          {t("clear")}
        </Button>
      ) : null}
    </fieldset>
  );
}
