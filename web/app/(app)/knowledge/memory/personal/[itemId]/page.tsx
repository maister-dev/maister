import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import {
  KnowledgeHeader,
  KnowledgeUnavailable,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import {
  WorkspaceConnections,
  WorkspaceNoteBody,
} from "@/components/brain/workspace-note-body";
import { PersonalMemoryPageEditor } from "@/components/librarian/personal-memory-page-editor";
import { requireActiveSession } from "@/lib/authz";
import { knowledgePageParams } from "@/lib/brain/knowledge-page-query";
import { knowledgeReferenceView } from "@/lib/brain/knowledge-ui";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { personalRevisionFromUrl } from "@/lib/personal-memory/page-http";
import {
  listPersonalMemoryRevisions,
  openPersonalMemoryPage,
  traversePersonalMemoryConnections,
} from "@/lib/personal-memory/page-reader";

const root = "/knowledge/memory/personal";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge.workspace");

  return { title: t("myMemory") };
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
  const query = knowledgePageParams(await searchParams);
  const revision = personalRevisionFromUrl(
    new URLSearchParams([...query].filter(([key]) => key === "revision")),
  );
  const before = personalRevisionFromUrl(
    new URLSearchParams({
      ...(query.has("before") && { revision: query.get("before")! }),
    }),
  );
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
    const [incoming, outgoing, history] = await Promise.all([
      traversePersonalMemoryConnections(db, owner.id, {
        ...selector,
        direction: "in",
      }),
      traversePersonalMemoryConnections(db, owner.id, {
        ...selector,
        direction: "out",
      }),
      listPersonalMemoryRevisions(db, owner.id, itemId, before),
    ]);

    return { note, incoming, outgoing, history };
  });

  if (view.state === "unavailable") return <KnowledgeUnavailable />;
  const { note, incoming, outgoing, history } = view.value;
  const path = `${root}/${encodeURIComponent(itemId)}`;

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
            outgoing={outgoing.items}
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
        <WorkspaceConnections
          incoming={incoming.items}
          outgoing={outgoing.items}
        />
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
