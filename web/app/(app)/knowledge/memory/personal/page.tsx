import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import {
  KnowledgeHeader,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { WorkspaceFolderTree } from "@/components/brain/workspace-folder-tree";
import { WorkspaceTagFilter } from "@/components/brain/workspace-tag-filter";
import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { PersonalMemoryPageEditor } from "@/components/librarian/personal-memory-page-editor";
import { PersonalMemoryPreferences } from "@/components/librarian/personal-memory-preferences";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { requireActiveSession } from "@/lib/authz";
import {
  knowledgePageParams,
  knowledgeContinuationHref,
} from "@/lib/brain/knowledge-page-query";
import { getDb } from "@/lib/db/client";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import { listPrivateScratchLessonCards } from "@/lib/personal-memory/scratch-lessons";
import { personalSearchFromUrl } from "@/lib/personal-memory/page-http";
import {
  browsePersonalMemoryFolders,
  searchPersonalMemoryPages,
} from "@/lib/personal-memory/page-reader";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import { getLibrarianConversationView } from "@/lib/librarian/view";

const path = "/knowledge/memory/personal";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge.workspace");

  return { title: t("myMemory") };
}

export default async function MyMemoryPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const owner = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const common = await getTranslations("common");
  const query = knowledgePageParams(await searchParams, ["cursor"]);
  const cursor = parseBrowserPageCursor(query.getAll("cursor"));
  const filters = new URLSearchParams(query);

  filters.delete("cursor");
  const input = personalSearchFromUrl(filters);
  const db = getDb();
  const [folders, results, projects, { conversation }, cards] =
    await Promise.all([
      browsePersonalMemoryFolders(db, owner.id, ""),
      readBrowserCursorPage(cursor, () =>
        searchPersonalMemoryPages(db, owner.id, {
          ...input,
          cursor: cursor.value,
        }),
      ),
      getVisibleProjects(owner.id, owner.role, db),
      getLibrarianConversationView(owner.id, db),
      listPrivateScratchLessonCards(db, owner.id),
    ]);

  return (
    <>
      <KnowledgeHeader activeTab="personal" title={t("workspace.myMemory")} />
      <div className="grid gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <aside>
          <WorkspaceFolderTree
            endpoint="/api/librarian/memory/folders"
            noteRoot={path}
            root={folders}
          />
        </aside>
        <div className="min-w-0 space-y-4">
          <PersonalMemoryPageEditor projects={projects} />
          <PersonalMemoryPreferences
            personalMemoryLanguage={conversation.personalMemoryLanguage ?? null}
            suggestPersonalLessonsAfterScratch={
              conversation.suggestPersonalLessonsAfterScratch ?? false
            }
          />
          {cards.length > 0 && (
            <section className={knowledgePanelClass}>
              <h2 className="text-sm font-semibold">
                {t("workspace.lessonCandidates")}
              </h2>
              <ul className="grid gap-2 pt-2 text-sm">
                {cards.map((card) => (
                  <li key={card.id}>
                    <Link
                      className="text-accent underline"
                      href={`${path}/review/${encodeURIComponent(card.runId)}/${encodeURIComponent(card.id)}`}
                    >
                      {card.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <ListFilterControls
            applied={{ q: input.q ?? "" }}
            label={t("workspace.myMemory")}
            preserveParams={["tag"]}
            search={{
              key: "q",
              label: t("workspace.pageSearch"),
              maxLength: 2000,
            }}
            selects={[]}
          />
          <WorkspaceTagFilter path={path} query={query} />
          {results && (
            <section className={knowledgePanelClass}>
              {results.items.length ? (
                <ul className="divide-y divide-line">
                  {results.items.map(({ ref, snippet, matchedBy }, index) => (
                    <li key={ref.id} className="py-3">
                      <Link
                        className="font-semibold underline-offset-2 hover:underline"
                        href={`${path}/${encodeURIComponent(ref.id)}`}
                      >
                        {ref.label}
                      </Link>
                      <p className="mt-1 whitespace-pre-line break-words text-xs text-mute">
                        {snippet}
                      </p>
                      {matchedBy && (
                        <p className="text-xs text-mute">
                          {t("workspace.searchEvidence", {
                            position: index + 1,
                            branches: matchedBy
                              .map((leg) => t(`workspace.branch.${leg}`))
                              .join(", "),
                          })}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-mute">{t("empty")}</p>
              )}
            </section>
          )}
          <CursorPager
            firstHref={
              query.has("cursor")
                ? knowledgeContinuationHref(path, filters)
                : undefined
            }
            labels={{
              ariaLabel: t("workspace.myMemory"),
              first: common("firstPage"),
              next: common("nextPage"),
              pageExpired: common("pageExpired"),
            }}
            nextHref={
              results?.nextCursor
                ? knowledgeContinuationHref(path, filters, results.nextCursor)
                : undefined
            }
            pageExpired={results === null}
          />
        </div>
      </div>
    </>
  );
}
