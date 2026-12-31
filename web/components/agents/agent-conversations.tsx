"use client";

import type { ReactElement } from "react";
import type { ProjectAgentConversationPage } from "@/lib/agent-conversations/thread-store";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useCallback, useState } from "react";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { Tabs } from "@/components/navigation/tabs";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { SearchField } from "@/components/ui/text-field";

import { agentNavigationState } from "./agent-history-state";
import { ConversationEntry } from "./conversation-entry";
import { useAgentWorkRead } from "./use-agent-work-read";

type ArchiveFilter = "open" | "archived" | "all";
type Selection = {
  query?: string;
  archive: ArchiveFilter;
  cursor?: string;
};

function attachmentTone(state: string): StatusChipTone {
  if (state === "attached") return "good";
  if (state === "deleted") return "danger";

  return "attention";
}

function syncPublicConversationUrl(selection: Selection): void {
  const params = new URLSearchParams(window.location.search);

  params.set("tab", "conversations");
  if (selection.archive === "open") params.delete("conversationArchive");
  else params.set("conversationArchive", selection.archive);
  if (selection.cursor) params.set("conversationCursor", selection.cursor);
  else params.delete("conversationCursor");
  window.history.replaceState(
    agentNavigationState(),
    "",
    `${window.location.pathname}?${params}`,
  );
}

export function AgentConversations({
  base,
  canStart,
  initialArchive = "open",
  initialCursor,
}: {
  base: string;
  canStart: boolean;
  initialArchive?: ArchiveFilter;
  initialCursor?: string;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const common = useTranslations("common");
  const activity = useTranslations("agentActivity");
  const [draft, setDraft] = useState("");
  const [revoked, setRevoked] = useState(false);
  const [selection, setSelection] = useState<Selection>({
    archive: initialArchive,
    cursor: initialCursor,
  });
  const handleUnavailable = useCallback(() => {
    setDraft("");
    setRevoked(true);
  }, []);
  const result = useAgentWorkRead<ProjectAgentConversationPage>(
    revoked ? null : "/api" + base + "/conversations/search",
    JSON.stringify(selection),
    handleUnavailable,
  );
  const page = result.staleValue;

  const tooLong = [...draft.trim()].length > 256;

  function updateSelection(next: Selection): void {
    setSelection(next);
    syncPublicConversationUrl(next);
  }

  if (revoked || result.kind === "unavailable")
    return <p role="alert">{t("error.unavailable")}</p>;

  return (
    <section
      aria-busy={result.kind === "pending"}
      className="space-y-4"
      data-testid="conversation-list"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{t("private")}</h2>
        {canStart ? (
          <ConversationEntry
            base={base}
            scope={{ kind: "general" }}
            onUnavailable={handleUnavailable}
          />
        ) : (
          <span className="text-sm text-mute">{t("cannotStart")}</span>
        )}
      </header>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (tooLong) return;
          updateSelection({
            archive: selection.archive,
            query: draft.trim() || undefined,
          });
        }}
      >
        <SearchField
          autoComplete="off"
          clearLabel={common("clearSearch")}
          errorMessage={tooLong ? t("searchTooLong") : undefined}
          label={t("search")}
          value={draft}
          onChange={setDraft}
          onClear={() => {
            setDraft("");
            updateSelection({ archive: selection.archive });
          }}
        />
        <Button disabled={tooLong} type="submit">
          {t("searchAction")}
        </Button>
        <Tabs
          activeKey={selection.archive}
          ariaLabel={t("archiveFilter")}
          items={(["open", "archived", "all"] as const).map((archive) => ({
            key: archive,
            label: t(archive),
          }))}
          mode="group"
          size="sm"
          onSelect={(key) => {
            if (key === "open" || key === "archived" || key === "all") {
              updateSelection({
                ...selection,
                archive: key,
                cursor: undefined,
              });
            }
          }}
        />
      </form>
      {result.kind === "error" ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0" role="alert">
            {activity("loadError")}
          </p>
          <Button size="sm" onClick={result.retry}>
            {activity("refresh")}
          </Button>
        </div>
      ) : null}
      {result.kind === "pending" && !page ? (
        <div className="space-y-2">
          <p className="text-sm text-mute" role="status">
            {t("loading")}
          </p>
          <div className="h-14 animate-pulse rounded-lg border border-line/60 bg-ivory" />
          <div className="h-14 animate-pulse rounded-lg border border-line/60 bg-ivory" />
        </div>
      ) : null}
      {page && !page.items.length && !page.limitation ? (
        <p>{t("empty")}</p>
      ) : null}
      {page?.limitation ? <p role="status">{t("partial")}</p> : null}
      <ul className="divide-y divide-line">
        {page?.items.map((item) => (
          <li key={item.conversationId} className="space-y-1.5 py-3">
            <Link
              className="font-semibold wrap-anywhere underline"
              href={`${base}/conversations/${encodeURIComponent(item.conversationId)}`}
              prefetch={false}
            >
              {item.label}
            </Link>
            <div className="flex flex-wrap items-center gap-2 text-xs text-mute">
              <LocalTime iso={item.updatedAt} />
              <StatusChip
                casing="normal"
                tone={attachmentTone(item.attachmentState)}
              >
                {t(`attachment.${item.attachmentState}`)}
              </StatusChip>
              {item.archivedAt ? (
                <StatusChip casing="normal" tone="neutral">
                  {t("archived")}
                </StatusChip>
              ) : null}
              {item.readOnly ? (
                <StatusChip casing="normal" tone="attention">
                  {t("readOnly")}
                </StatusChip>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      <CursorPager
        disabled={result.kind === "pending"}
        labels={{
          ariaLabel: t("pages"),
          first: common("firstPage"),
          next: activity("nextPage"),
          pageExpired: common("pageExpired"),
        }}
        pageExpired={result.kind === "expired"}
        onFirst={
          selection.cursor || result.kind === "expired"
            ? () => updateSelection({ ...selection, cursor: undefined })
            : undefined
        }
        onNext={
          page?.nextCursor
            ? () =>
                updateSelection({
                  ...selection,
                  cursor: page.nextCursor ?? undefined,
                })
            : undefined
        }
      />
    </section>
  );
}
