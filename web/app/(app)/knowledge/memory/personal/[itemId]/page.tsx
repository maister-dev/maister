import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { z } from "zod";

import {
  KnowledgeHeader,
  KnowledgeUnavailable,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import {
  WorkspaceConnections,
  WorkspaceNoteBody,
} from "@/components/brain/workspace-note-body";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { PersonalMemoryPageEditor } from "@/components/librarian/personal-memory-page-editor";
import { requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { knowledgePageParams } from "@/lib/brain/knowledge-page-query";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";
import { knowledgeReferenceView } from "@/lib/brain/knowledge-ui";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import { personalRevisionFromUrl } from "@/lib/personal-memory/page-http";
import {
  listPersonalMemoryRevisions,
  openPersonalMemoryPage,
  readPersonalMemoryInlineTargets,
  traversePersonalMemoryConnections,
} from "@/lib/personal-memory/page-reader";

const root = "/knowledge/memory/personal";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge.workspace");

  return { title: t("myMemory") };
}

const itemIdSchema = z.uuid();

function pageSelection(raw: KnowledgePageQuery) {
  try {
    const query = knowledgePageParams(raw, ["inCursor", "outCursor"]);

    requireKnowledgeQueryKeys(
      query,
      ["revision", "before", "inCursor", "outCursor"],
      ["inCursor", "outCursor"],
    );

    return {
      query,
      revision: personalRevisionFromUrl(
        new URLSearchParams([...query].filter(([key]) => key === "revision")),
      ),
      before: personalRevisionFromUrl(
        new URLSearchParams(
          query.has("before") ? { revision: query.get("before")! } : {},
        ),
      ),
    };
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG") notFound();
    throw error;
  }
}

export default async function MyMemoryNote({
  params,
  searchParams,
}: {
  params: Promise<{ itemId: string }>;
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const owner = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const common = await getTranslations("common");
  const { itemId } = await params;

  if (!itemIdSchema.safeParse(itemId).success) notFound();
  const { query, revision, before } = pageSelection(await searchParams);
  const inCursor = parseBrowserPageCursor(query.getAll("inCursor"));
  const outCursor = parseBrowserPageCursor(query.getAll("outCursor"));
  const db = getDb();
  const view = await knowledgeReferenceView(async () => {
    const note = await openPersonalMemoryPage(db, owner.id, {
      itemId,
      revision,
    }).catch((error: unknown) => {
      if (isMaisterError(error) && error.details?.reason === "not_found")
        notFound();
      throw error;
    });
    const selector = { itemId, revision: note.revision, limit: 50 };
    const [incoming, outgoing, history, inlineTargets] = await Promise.all([
      readBrowserCursorPage(inCursor, () =>
        traversePersonalMemoryConnections(
          db,
          owner.id,
          {
            ...selector,
            direction: "in",
            cursor: inCursor.value,
          },
          "links",
        ),
      ),
      readBrowserCursorPage(outCursor, () =>
        traversePersonalMemoryConnections(db, owner.id, {
          ...selector,
          direction: "out",
          cursor: outCursor.value,
        }),
      ),
      listPersonalMemoryRevisions(db, owner.id, itemId, before),
      readPersonalMemoryInlineTargets(db, owner.id, {
        itemId,
        revision: note.revision,
      }),
    ]);

    return { note, incoming, outgoing, history, inlineTargets };
  });

  if (view.state === "unavailable") return <KnowledgeUnavailable />;
  const { note, incoming, outgoing, history, inlineTargets } = view.value;
  const path = `${root}/${encodeURIComponent(itemId)}`;
  const connectionHref = (key: "inCursor" | "outCursor", cursor?: string) => {
    const next = new URLSearchParams(query);

    if (cursor) next.set(key, cursor);
    else next.delete(key);

    return `${path}${next.size ? "?" + next.toString() : ""}#connections`;
  };

  return (
    <>
      <KnowledgeHeader activeTab="personal" title={note.title} />
      <div className="space-y-4">
        <section className={knowledgePanelClass}>
          {note.path && (
            <p className="mb-3 font-mono text-xs text-mute">{note.path}</p>
          )}
          <WorkspaceNoteBody
            markdown={note.content}
            outgoing={inlineTargets.items}
          />
          <ul className="mt-3 flex flex-wrap gap-2">
            {note.tags.map((tag) => (
              <li key={tag}>
                <Link
                  className="text-sm underline underline-offset-2"
                  href={`${root}?${new URLSearchParams({ tag })}`}
                >
                  #{tag}
                </Link>
              </li>
            ))}
          </ul>
        </section>
        <details
          className={knowledgePanelClass}
          open={before !== undefined || undefined}
        >
          <summary className="cursor-pointer text-sm font-semibold">
            {t("recordRevisions")}
          </summary>
          <ul className="mt-2 flex flex-wrap gap-3">
            {history.revisions.map((entry) => (
              <li key={entry}>
                <Link
                  aria-current={entry === note.revision ? "page" : undefined}
                  className="text-sm underline underline-offset-2"
                  href={`${path}?revision=${entry}`}
                >
                  r{entry}
                </Link>
              </li>
            ))}
          </ul>
          {history.next && (
            <Link
              className="text-sm underline"
              href={`${path}?${new URLSearchParams({ before: String(history.next), ...(revision && { revision: String(revision) }) })}`}
            >
              {common("nextPage")}
            </Link>
          )}
        </details>
        <div id="connections">
          <WorkspaceConnections
            incoming={incoming?.items ?? []}
            outgoing={outgoing?.items ?? []}
          />
          {(
            [
              ["inCursor", incoming],
              ["outCursor", outgoing],
            ] as const
          ).map(([key, page]) => (
            <CursorPager
              key={key}
              firstHref={query.has(key) ? connectionHref(key) : undefined}
              labels={{
                ariaLabel: t(
                  key === "inCursor"
                    ? "workspace.incoming"
                    : "workspace.outgoing",
                ),
                first: common("firstPage"),
                next: common("nextPage"),
                pageExpired: common("pageExpired"),
              }}
              nextHref={
                page?.nextCursor
                  ? connectionHref(key, page.nextCursor)
                  : undefined
              }
              pageExpired={page === null}
            />
          ))}
        </div>
        {revision === undefined ? (
          <PersonalMemoryPageEditor key={note.revision} page={note} />
        ) : (
          <Link className="text-sm underline" href={path}>
            {t("currentRecord")}
          </Link>
        )}
      </div>
    </>
  );
}
