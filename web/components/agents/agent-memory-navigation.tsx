"use client";

import type {
  listMemoryBacklinks,
  listMemoryTags,
} from "@/lib/agent-memory-vault/index-queries";
import type { searchMemory } from "@/lib/agent-memory-vault/search";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { useUrlFilters } from "@/components/filters/use-url-filters";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { SearchField } from "@/components/ui/text-field";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";

import {
  displayIssue,
  memoryAccessDenied,
  vaultRequest,
  type Issue,
} from "./agent-memory-requests";
import { ConversationEntry } from "./conversation-entry";

type Tags = Awaited<ReturnType<typeof listMemoryTags>>;
type Results = Awaited<ReturnType<typeof searchMemory>>;
type Backlinks = Awaited<ReturnType<typeof listMemoryBacklinks>>;
export type MemoryQuery = Record<string, string | readonly string[]>;
type MemoryHref = (target: string, extra?: MemoryQuery) => string;
type Read<T> = { data: T; issue?: never } | { data?: never; issue: Issue };

const defaults = { memorySearch: "" };
const noteParams = [
  "memoryNoteId",
  "memoryRevision",
  "memoryView",
  "memoryCursor",
  "memoryHistoryCursor",
] as const;
const catalogParams = [
  "owner",
  "projectId",
  "companyId",
  "agentId",
  "cursor",
] as const;
const preserveSearchParams = [
  "locationId",
  "binding",
  "tab",
  "memoryPath",
  "memoryTag",
  "memoryTagCursor",
  "memoryBacklinkCursor",
  ...noteParams,
  ...catalogParams,
] as const;

function useIndexRead<T>(
  url: string | null,
  version: number,
  onUnavailable: () => void,
): Read<T> | undefined {
  const [loaded, setLoaded] = useState<{
    url: string;
    version: number;
    result: Read<T>;
  }>();

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const store = (result: Read<T>) => {
      if (controller.signal.aborted) return;
      if (result.issue && memoryAccessDenied(result.issue))
        return onUnavailable();
      setLoaded({ url, version, result });
    };

    void vaultRequest<T>(url, { signal: controller.signal })
      .then((data) => store({ data }))
      .catch((error: unknown) => store({ issue: displayIssue(error) }));

    return () => controller.abort();
  }, [url, version, onUnavailable]);

  return loaded?.url === url && loaded.version === version
    ? loaded.result
    : undefined;
}

function cursorExpired(cursor: string | undefined, issue?: Issue): boolean {
  return Boolean(
    cursor && (issue?.code === "CONFIG" || issue?.code === "CONFLICT"),
  );
}

export function AgentMemoryNavigation({
  api,
  conversationBase,
  href,
  path,
  note,
  version,
  onUnavailable,
}: {
  api: string;
  conversationBase?: string;
  href: MemoryHref;
  path: string;
  note: boolean;
  version: number;
  onUnavailable: () => void;
}) {
  const t = useTranslations("agentVault");
  const search = useSearchParams();
  const common = useTranslations("common");
  const q = search.get("memorySearch") ?? "";
  const tag = search.get("memoryTag") ?? "";
  const searchCursors = search.getAll("memorySearchCursor");
  const tagCursors = search.getAll("memoryTagCursor");
  const backlinkCursors = search.getAll("memoryBacklinkCursor");
  const searchCursor = parseBrowserPageCursor(searchCursors);
  const tagCursor = parseBrowserPageCursor(tagCursors);
  const backlinkCursor = parseBrowserPageCursor(backlinkCursors);
  const { values, setFilter, setTextFilter } = useUrlFilters({
    defaults,
    preserveParams: preserveSearchParams,
    resetParams: ["memorySearchCursor"],
  });
  const filter = {
    ...(q && { memorySearch: q }),
    ...(tag && { memoryTag: tag }),
    memorySearchCursor: searchCursors,
    memoryTagCursor: tagCursors,
    memoryBacklinkCursor: backlinkCursors,
  };
  const retained = (keys: readonly string[]): Record<string, string> =>
    Object.fromEntries(
      keys.flatMap((key) => {
        const value = search.get(key);

        return value ? [[key, value]] : [];
      }),
    );
  const catalog = search.has("locationId") ? retained(catalogParams) : {};
  const noteSelection = retained(noteParams);
  const currentHref = (extra: MemoryQuery) =>
    href(path, { ...catalog, ...noteSelection, ...extra });
  const tags = useIndexRead<Tags>(
    tagCursor.malformed
      ? null
      : tagCursor.value
        ? `${api}/tags?${new URLSearchParams({ cursor: tagCursor.value })}`
        : `${api}/tags`,
    version,
    onUnavailable,
  );
  const results = useIndexRead<Results>(
    (q || tag) && !searchCursor.malformed
      ? `${api}/search?${new URLSearchParams({
          ...(q && { q }),
          ...(tag && { tag }),
          ...(searchCursor.value && { cursor: searchCursor.value }),
        })}`
      : null,
    version,
    onUnavailable,
  );
  const backlinks = useIndexRead<Backlinks>(
    note && !backlinkCursor.malformed
      ? `${api}/backlinks?${new URLSearchParams({
          path,
          ...(backlinkCursor.value && { cursor: backlinkCursor.value }),
        })}`
      : null,
    version,
    onUnavailable,
  );
  const withCursor = (key: string, value?: string) => {
    const selection: MemoryQuery = { ...filter };

    if (value) selection[key] = value;
    else delete selection[key];

    return selection;
  };
  const tagExpired =
    tagCursor.malformed || cursorExpired(tagCursor.value, tags?.issue);
  const searchExpired =
    searchCursor.malformed || cursorExpired(searchCursor.value, results?.issue);
  const backlinkExpired =
    backlinkCursor.malformed ||
    cursorExpired(backlinkCursor.value, backlinks?.issue);
  const issue =
    (tagExpired ? undefined : tags?.issue) ??
    (searchExpired ? undefined : results?.issue) ??
    (backlinkExpired ? undefined : backlinks?.issue);
  const pagerLabels = {
    first: common("firstPage"),
    pageExpired: common("pageExpired"),
  };

  return (
    <section aria-label={t("browse")} className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <SearchField
          clearLabel={common("clearSearch")}
          label={t("searchNotes")}
          maxLength={2000}
          name="memorySearch"
          value={values.memorySearch}
          onChange={(value) => setTextFilter("memorySearch", value)}
          onClear={() => setFilter("memorySearch", "")}
        />
        {q || tag ? (
          <Link
            href={currentHref({
              memoryTagCursor: tagCursors,
              memoryBacklinkCursor: backlinkCursors,
            })}
          >
            {t("resetFilters")}
          </Link>
        ) : null}
      </div>
      {issue ? (
        <p role="alert">
          {t(issue.code === "CONFIG" ? "invalid" : "loadError")}
        </p>
      ) : null}
      {tags?.data?.items.length ? (
        <nav aria-label={t("tags")} className="flex flex-wrap gap-3 text-sm">
          {tags.data.items.map((item) => (
            <Link
              key={item.tag}
              aria-current={tag === item.tag ? "true" : undefined}
              href={currentHref({
                ...withCursor("memorySearchCursor"),
                memoryTag: item.tag,
              })}
            >
              {item.tag} ({item.count})
            </Link>
          ))}
        </nav>
      ) : null}
      <CursorPager
        firstHref={
          tagCursor.present
            ? currentHref(withCursor("memoryTagCursor"))
            : undefined
        }
        labels={{ ...pagerLabels, ariaLabel: t("tags"), next: t("nextTags") }}
        nextHref={
          tags?.data?.nextCursor
            ? currentHref(withCursor("memoryTagCursor", tags.data.nextCursor))
            : undefined
        }
        pageExpired={tagExpired}
      />
      {results?.data ? (
        <section
          aria-label={t("searchResults")}
          className="space-y-2 rounded-xl border border-line p-3"
        >
          <h2 className="m-0 text-sm font-semibold">{t("searchResults")}</h2>
          {results.data.hits.length ? (
            <ul className="m-0 list-none space-y-2 p-0">
              {results.data.hits.map((hit) => (
                <li key={hit.noteId}>
                  <Link
                    className="break-all"
                    href={href(hit.path, {
                      ...catalog,
                      ...withCursor("memoryBacklinkCursor"),
                    })}
                  >
                    {hit.path}
                  </Link>
                  <p className="m-0 break-words text-sm text-mute">
                    {hit.snippet}
                  </p>
                  {conversationBase ? (
                    <ConversationEntry
                      base={conversationBase}
                      onUnavailable={onUnavailable}
                      scope={{
                        kind: "memory",
                        noteId: hit.noteId,
                        revisionId: hit.revisionId,
                      }}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-sm text-mute">{t("noMatches")}</p>
          )}
        </section>
      ) : null}
      <CursorPager
        firstHref={
          searchCursor.present
            ? currentHref(withCursor("memorySearchCursor"))
            : undefined
        }
        labels={{
          ...pagerLabels,
          ariaLabel: t("searchResults"),
          next: t("nextResults"),
        }}
        nextHref={
          results?.data?.nextCursor
            ? currentHref(
                withCursor("memorySearchCursor", results.data.nextCursor),
              )
            : undefined
        }
        pageExpired={searchExpired}
      />
      {note && backlinks?.data ? (
        <section
          aria-label={t("backlinks")}
          className="space-y-2 rounded-xl border border-line p-3"
        >
          <h2 className="m-0 text-sm font-semibold">{t("backlinks")}</h2>
          {backlinks.data.items.length ? (
            <ul className="m-0 list-none space-y-1 p-0">
              {backlinks.data.items.map((link) => (
                <li key={link.noteId}>
                  <Link className="break-all" href={href(link.path)}>
                    {link.path}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-sm text-mute">{t("noBacklinks")}</p>
          )}
        </section>
      ) : null}
      {note ? (
        <CursorPager
          firstHref={
            backlinkCursor.present
              ? currentHref(withCursor("memoryBacklinkCursor"))
              : undefined
          }
          labels={{
            ...pagerLabels,
            ariaLabel: t("backlinks"),
            next: t("nextBacklinks"),
          }}
          nextHref={
            backlinks?.data?.nextCursor
              ? currentHref(
                  withCursor("memoryBacklinkCursor", backlinks.data.nextCursor),
                )
              : undefined
          }
          pageExpired={backlinkExpired}
        />
      ) : null}
      {backlinks?.data?.structure ? (
        <section
          aria-label={t("noteStructure")}
          className="space-y-2 rounded-xl border border-line p-3 text-sm"
        >
          {backlinks.data.structure.state === "repair" ? (
            <p role="status">{t("needsRepair")}</p>
          ) : null}
          {backlinks.data.structure.aliases.length ? (
            <p>
              {t("aliases", {
                aliases: backlinks.data.structure.aliases.join(", "),
              })}
            </p>
          ) : null}
          {backlinks.data.structure.links.length ? (
            <ul className="m-0 list-none space-y-1 p-0">
              {backlinks.data.structure.links.map((link) => (
                <li key={link.raw} className="break-all">
                  {link.notePath ? (
                    <Link href={href(link.notePath)}>{link.raw}</Link>
                  ) : link.href ? (
                    <Link href={link.href}>{link.raw}</Link>
                  ) : (
                    <span>{t("unresolvedLink", { target: link.raw })}</span>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
