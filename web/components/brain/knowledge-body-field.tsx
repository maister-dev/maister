"use client";

import type { KeyboardEvent, ReactElement } from "react";
import type { TextareaFieldProps } from "@/components/ui/text-field";
import type { Owner } from "@/lib/company/types";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { buttonRecipe } from "@/components/ui/primitives";
import { TextareaField } from "@/components/ui/text-field";
import { splitFrontmatter } from "@/lib/knowledge-markdown/frontmatter";
import { readKnowledgeLinks } from "@/lib/knowledge-markdown/links";
import { knowledgeLookupKey } from "@/lib/knowledge-markdown/paths";

type Completion = Readonly<{ start: number; end: number; query: string }>;

const choice = z.object({
  id: z.string(),
  title: z.string(),
  path: z.string().nullish(),
  lifecycle: z.string().optional(),
});

type Choice = z.infer<typeof choice>;
const personalChoices = z.object({
  items: z.array(
    z.object({
      ref: z.object({ id: z.string(), label: z.string() }),
      path: z.string().nullish(),
    }),
  ),
});

function atCaret(field: HTMLTextAreaElement): Completion | null {
  const { value, selectionStart, selectionEnd } = field;

  if (selectionStart !== selectionEnd) return null;
  const match = /\[\[([^\[\]|#\r\n]{1,256})$/.exec(
    value.slice(0, selectionStart),
  );

  if (!match || !match[1]?.trim()) return null;
  const { bodyOffset } = splitFrontmatter(value);

  if (match.index < bodyOffset) return null;
  const tail = value.slice(selectionStart);
  const closing = /^[^\[\]\r\n]*\]\]/.exec(tail);

  if (closing && closing[0] !== "]]") return null;
  const end = selectionStart + (closing?.[0].length ?? 0);

  // Use the same Markdown rules as publication, including ignored code and escapes.
  const probe =
    value.slice(bodyOffset, match.index) + "[[candidate]]" + value.slice(end);

  try {
    if (
      !readKnowledgeLinks(probe, bodyOffset).some(
        ({ start }) => start === match.index,
      )
    )
      return null;
  } catch {
    return null; // The editor's save validation reports the page-wide link limit.
  }

  return { start: match.index, end, query: match[1].trim() };
}

type Props = Omit<TextareaFieldProps, "value" | "onChange" | "inputRef"> & {
  value: string;
  onChange: (value: string) => void;
  scope?: Owner | "personal";
  pageId?: string;
};

export function KnowledgeBodyField({
  scope,
  pageId,
  value,
  onChange,
  ...field
}: Props): ReactElement {
  const t = useTranslations("knowledge");
  const personal = scope === "personal";
  const input = useRef<HTMLTextAreaElement>(null);
  const suggestionsId = useId();
  const [completion, setCompletion] = useState<Completion | null>(null);
  const [selection, setSelection] = useState<{
    url: string;
    id: string;
  } | null>(null);
  const [response, setResponse] = useState<{
    url: string;
    choices: Choice[];
    failed: boolean;
  } | null>(null);

  const query = completion?.query.split("/").at(-1)?.trim();
  let url: string | undefined;

  if (scope && query && !field.isDisabled) {
    const params = new URLSearchParams(
      scope === "personal"
        ? { view: "pages" }
        : {
            ownerKind: scope.kind,
            ownerId:
              scope.kind === "project" ? scope.projectId : scope.companyId,
          },
    );

    params.set("q", query);
    params.set("limit", "8");
    url =
      (personal ? "/api/librarian/memory?" : "/api/knowledge?") +
      params.toString();
  }

  useEffect(() => {
    const requestUrl = url;

    if (!requestUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      async function load(requestUrl: string): Promise<void> {
        try {
          const result = await fetch(requestUrl, { signal: controller.signal });

          if (!result.ok) throw new Error("Could not search for wiki links");
          const payload: unknown = await result.json();
          const choices = personal
            ? personalChoices.parse(payload).items.map(({ ref, path }) => ({
                id: ref.id,
                title: ref.label,
                path,
              }))
            : z.object({ items: z.array(choice) }).parse(payload).items;

          if (!controller.signal.aborted)
            setResponse({ url: requestUrl, choices, failed: false });
        } catch {
          if (!controller.signal.aborted)
            setResponse({ url: requestUrl, choices: [], failed: true });
        }
      }

      void load(requestUrl);
    }, 150);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, personal]);

  function updateCompletion(): void {
    if (input.current) setCompletion(atCaret(input.current));
  }

  function closeCompletion(): void {
    setCompletion(null);
    setSelection(null);
  }

  function insert(item: Choice): void {
    if (!completion || !input.current) return;
    const address = item.path ?? item.title;
    const link = address === item.title ? address : address + "|" + item.title;
    const text = "[[" + link + "]]";
    const position = completion.start + text.length;
    const next =
      value.slice(0, completion.start) + text + value.slice(completion.end);

    if (field.maxLength && next.length > field.maxLength) return;
    onChange(next);
    closeCompletion();
    const textarea = input.current;

    textarea.focus();
    requestAnimationFrame(() => textarea.setSelectionRange(position, position));
  }

  const current = url && response?.url === url ? response : null;
  const choices = (current?.choices ?? []).filter((item, _index, all) => {
    const key = knowledgeLookupKey(item.path ?? item.title);

    return (
      item.id !== pageId &&
      (!item.lifecycle || item.lifecycle === "active") &&
      !/[\p{Cc}\p{Cs}\[\]|#]/u.test(item.path ?? item.title) &&
      !/[\p{Cc}\p{Cs}\[\]|]/u.test(item.title) &&
      (item.path ||
        all.every(
          (other) =>
            other.id === item.id ||
            (knowledgeLookupKey(other.title) !== key &&
              knowledgeLookupKey(other.path ?? "") !== key),
        ))
    );
  });
  const activeIndex =
    url && selection?.url === url
      ? choices.findIndex((item) => item.id === selection.id)
      : -1;
  const optionId = (index: number): string => `${suggestionsId}-${index}`;

  function navigate(event: KeyboardEvent<HTMLElement>): void {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && url) {
      event.preventDefault();
      event.stopPropagation();
      closeCompletion();

      return;
    }
    if (!url || !choices.length) return;
    if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      insert(choices[activeIndex]!);

      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const next =
      event.key === "ArrowDown"
        ? (activeIndex + 1) % choices.length
        : activeIndex < 1
          ? choices.length - 1
          : activeIndex - 1;

    event.preventDefault();
    event.stopPropagation();
    setSelection({ url, id: choices[next]!.id });
  }

  return (
    <div
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          closeCompletion();
      }}
    >
      <TextareaField
        {...field}
        aria-activedescendant={
          activeIndex >= 0 ? optionId(activeIndex) : undefined
        }
        aria-autocomplete={scope ? "list" : undefined}
        aria-controls={choices.length ? suggestionsId : undefined}
        inputRef={input}
        value={value}
        onChange={(next) => {
          onChange(next);
          setSelection(null);
          updateCompletion();
        }}
        onKeyDown={(event) => {
          field.onKeyDown?.(event);
          navigate(event);
        }}
        onKeyUp={(event) => {
          if (
            !["Escape", "Tab", "ArrowUp", "ArrowDown", "Enter"].includes(
              event.key,
            )
          )
            updateCompletion();
        }}
        onMouseUp={updateCompletion}
      />
      {url && (
        <p className={current?.failed ? undefined : "sr-only"} role="status">
          {current?.failed
            ? t("workspace.linkSearchFailed")
            : current
              ? t("workspace.linkSuggestionCount", { count: choices.length })
              : t("workspace.loading")}
        </p>
      )}
      {choices.length > 0 && (
        <ul
          aria-label={t("workspace.linkSuggestions")}
          className="mt-1 grid gap-1"
          id={suggestionsId}
          role="listbox"
        >
          {choices.map((item, index) => (
            <li key={item.id} role="none">
              <button
                aria-selected={index === activeIndex}
                className={buttonRecipe({
                  className:
                    "h-auto w-full justify-start whitespace-normal text-left aria-selected:bg-ivory",
                  size: "sm",
                  variant: "ghost",
                })}
                id={optionId(index)}
                role="option"
                tabIndex={-1}
                type="button"
                onClick={() => insert(item)}
                onMouseDown={(event) => {
                  if (event.button === 0) event.preventDefault();
                }}
              >
                {item.title}
                {item.path && item.path !== item.title && (
                  <span> · {item.path}</span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
