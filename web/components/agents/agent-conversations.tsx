"use client";

import type { ReactElement } from "react";
import type { ProjectAgentConversationPage } from "@/lib/agent-conversations/thread-store";

import { useTranslations } from "next-intl";
import Link from "next/link";
import { useState } from "react";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { SearchField } from "@/components/ui/text-field";

import { useAgentWorkRead } from "./use-agent-work-read";
import { ConversationEntry } from "./conversation-entry";

type Selection = {
  query?: string;
  archive: "open" | "archived" | "all";
  cursor?: string;
};

export function AgentConversations({
  base,
  canStart,
}: {
  base: string;
  canStart: boolean;
}): ReactElement {
  const t = useTranslations("agentActivity.conversation");
  const common = useTranslations("common");
  const activity = useTranslations("agentActivity");
  const [draft, setDraft] = useState("");
  const [selection, setSelection] = useState<Selection>({ archive: "open" });
  const result = useAgentWorkRead<ProjectAgentConversationPage>(
    "/api" + base + "/conversations/search",
    JSON.stringify(selection),
  );
  const page = result.kind === "ready" ? result.value : null;

  if (result.kind === "unavailable")
    return <p role="alert">{t("error.unavailable")}</p>;

  return (
    <section className="space-y-4" data-testid="conversation-list">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{t("private")}</h2>
        {canStart ? (
          <ConversationEntry base={base} scope={{ kind: "general" }} />
        ) : (
          <span className="text-sm text-mute">{t("cannotStart")}</span>
        )}
      </header>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setSelection({
            archive: selection.archive,
            query: draft.trim() || undefined,
          });
        }}
      >
        <SearchField
          autoComplete="off"
          label={t("search")}
          value={draft}
          onChange={(value) => setDraft(value)}
        />
        <Button disabled={[...draft.trim()].length > 256} type="submit">
          {t("searchAction")}
        </Button>
        <div
          aria-label={t("archiveFilter")}
          className="flex gap-1"
          role="group"
        >
          {(["open", "archived", "all"] as const).map((archive) => (
            <Button
              key={archive}
              aria-pressed={selection.archive === archive}
              size="sm"
              variant={selection.archive === archive ? "primary" : "secondary"}
              onClick={() =>
                setSelection({ ...selection, archive, cursor: undefined })
              }
            >
              {t(archive)}
            </Button>
          ))}
        </div>
      </form>
      {result.kind === "error" ? (
        <Button onClick={result.retry}>{activity("refresh")}</Button>
      ) : null}
      {result.kind === "pending" ? <p role="status">{t("loading")}</p> : null}
      {page && !page.items.length && !page.limitation ? (
        <p>{t("empty")}</p>
      ) : null}
      {page?.limitation ? <p role="status">{t("partial")}</p> : null}
      <ul className="divide-y divide-line">
        {page?.items.map((item) => (
          <li key={item.conversationId} className="space-y-1 py-3">
            <Link
              className="font-semibold wrap-anywhere underline"
              href={`${base}/conversations/${encodeURIComponent(item.conversationId)}`}
              prefetch={false}
            >
              {item.label}
            </Link>
            <p className="text-xs text-mute">
              <LocalTime iso={item.updatedAt} /> ·{" "}
              {t(`attachment.${item.attachmentState}`)}
              {item.archivedAt ? " · " + t("archived") : null}
              {item.readOnly ? " · " + t("readOnly") : null}
            </p>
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
          selection.cursor
            ? () => setSelection({ ...selection, cursor: undefined })
            : undefined
        }
        onNext={
          page?.nextCursor
            ? () =>
                setSelection({
                  ...selection,
                  cursor: page.nextCursor ?? undefined,
                })
            : undefined
        }
      />
    </section>
  );
}
