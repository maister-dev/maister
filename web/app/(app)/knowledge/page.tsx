import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { getTranslations } from "next-intl/server";
import pino from "pino";

import { BrainStatusStrip } from "@/components/brain/brain-status-strip";
import { KnowledgeAddNoteButton } from "@/components/brain/knowledge-decision-controls";
import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import {
  HighlightedSnippet,
  KnowledgeHeader,
  KnowledgeOwner,
  KnowledgeStatusBadge,
  knowledgePanelClass,
  resolveKnowledgeStatusBadge,
} from "@/components/brain/knowledge-view";
import { requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { readServerClockMs } from "@/lib/server-clock";
import { getDb } from "@/lib/db/client";
import { getKnowledgeStatus } from "@/lib/brain/knowledge-direct";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import {
  knowledgeOwnerChoices,
  knowledgeOwnerValue,
  readKnowledgeProvenanceMap,
} from "@/lib/brain/knowledge-ui";
import {
  knowledgeSearchPageQuery,
  knowledgePageParams,
  knowledgeContinuationHref,
} from "@/lib/brain/knowledge-page-query";
import { KNOWLEDGE_KINDS } from "@/lib/brain/record-types";

const log = pino({
  name: "app:knowledge",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("title") };
}

export default async function KnowledgePage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [t, tCommon] = await Promise.all([
    getTranslations("knowledge"),
    getTranslations("common"),
  ]);
  const query = knowledgePageParams(await searchParams, ["cursor"]);
  const cursor = parseBrowserPageCursor(query.getAll("cursor"));

  query.delete("cursor");
  const input = knowledgeSearchPageQuery(query);
  const startedAt = readServerClockMs();
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();
  const [page, owners, proposalOwners, status] = await Promise.all([
    readBrowserCursorPage(cursor, () =>
      searchKnowledge(db, principal, { ...input, cursor: cursor.value }),
    ),
    knowledgeOwnerChoices(db, principal, "knowledge:read"),
    knowledgeOwnerChoices(db, principal, "knowledge:propose"),
    getKnowledgeStatus(
      db,
      principal,
      input.owner?.kind === "project"
        ? { projectId: input.owner.projectId }
        : {},
    ).catch(() => ({
      retrievalMode: "lexical-only" as const,
      indexedCount: 0,
      chunkCount: 0,
      lastIndexedAt: null,
      embeddingModel: null,
      embeddingDimensions: null,
    })),
  ]);
  const provenanceMap = page?.items.length
    ? await readKnowledgeProvenanceMap(
        db,
        page.items.map((item) => ({ id: item.id, revision: item.revision })),
      )
    : new Map<string, string>();
  const ownerProjectNames = new Map(
    owners.map((choice) => [choice.value, choice.projectName]),
  );

  log.debug(
    {
      ownerFilter: input.owner ? knowledgeOwnerValue(input.owner) : "all",
      retrievalMode: page?.retrievalMode ?? status.retrievalMode,
      resultCount: page?.items.length ?? 0,
      durationMs: readServerClockMs() - startedAt,
    },
    "[KnowledgePage.load] rendered knowledge browse/search page",
  );

  return (
    <>
      <KnowledgeHeader activeTab="browse">
        <KnowledgeAddNoteButton
          defaultOwner={input.owner}
          owners={proposalOwners}
        />
        {proposalOwners.length > 0 ? (
          <Link
            href={
              input.owner?.kind === "project"
                ? `/knowledge/proposals/new?${new URLSearchParams({ owner: knowledgeOwnerValue(input.owner) })}`
                : "/knowledge/proposals/new"
            }
          >
            {t("propose")}
          </Link>
        ) : null}
        {user.role === "admin" ? (
          <Link href="/settings/company-grants">{t("companyAccess")}</Link>
        ) : null}
      </KnowledgeHeader>
      <BrainStatusStrip
        className="mb-4"
        settingsHref="/settings"
        status={{
          ...status,
          retrievalMode: page?.retrievalMode ?? status.retrievalMode,
        }}
      />
      <ListFilterControls
        applied={{
          owner: input.owner ? knowledgeOwnerValue(input.owner) : "",
          q: input.q ?? "",
          kind: input.kind ?? "",
          confirmation: input.confirmation ?? "",
          freshness: input.freshness ?? "",
          conflict: input.conflict ?? "",
        }}
        label={t("title")}
        preserveParams={["limit"]}
        search={{ key: "q", label: t("search"), maxLength: 2000 }}
        selects={[
          {
            key: "owner",
            label: t("owner"),
            options: [
              { value: "", label: t("allAccessible") },
              ...owners.map((owner) => ({
                value: String(owner.value),
                label: owner.projectName ?? t("company"),
              })),
            ],
          },
          {
            key: "kind",
            label: t("kind"),
            options: [
              { value: "", label: t("allKinds") },
              ...KNOWLEDGE_KINDS.map((kind) => ({
                value: String(kind),
                label: t(`kindValue.${kind}`),
              })),
            ],
          },
          {
            key: "confirmation",
            label: t("confirmation"),
            options: [
              { value: "", label: t("allStates") },
              ...["unconfirmed", "confirmed", "revoked"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
          {
            key: "freshness",
            label: t("freshness"),
            options: [
              { value: "", label: t("allStates") },
              ...["current", "stale", "unknown"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
          {
            key: "conflict",
            label: t("conflicts"),
            options: [
              { value: "", label: t("allStates") },
              ...["unresolved", "resolved"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
        ]}
      />
      {page === null ? null : page.items.length === 0 ? (
        <p className={`${knowledgePanelClass} text-sm text-mute`} role="status">
          {t("empty")}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-paper">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">{t("records")}</caption>
            <thead className="border-b border-line bg-ivory text-xs text-mute">
              <tr>
                {[
                  "titleLabel",
                  "owner",
                  "basis",
                  "confirmation",
                  "freshness",
                ].map((key) => (
                  <th key={key} className="p-3" scope="col">
                    {t(key)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.items.map((record) => {
                const badge = resolveKnowledgeStatusBadge({
                  freshnessState: record.freshnessState,
                  confirmationState: record.confirmationState,
                  provenance: provenanceMap.get(record.id) ?? null,
                });

                return (
                  <tr
                    key={record.id}
                    className="border-b border-line last:border-0"
                  >
                    <td className="max-w-[44ch] p-3 align-top">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          className="font-semibold text-ink underline"
                          href={`/knowledge/${encodeURIComponent(record.id)}`}
                        >
                          {record.title}
                        </Link>
                        <KnowledgeStatusBadge
                          label={t(`disclosure.badge.${badge}`)}
                          status={badge}
                        />
                      </div>
                      <HighlightedSnippet
                        className="mt-1 whitespace-pre-wrap break-words text-xs text-mute"
                        fallback={record.assertionPreview}
                        tokens={record.snippet}
                      />
                      {record.assertionTruncated ? (
                        <span className="text-xs text-mute">
                          {t("previewTruncated")}
                        </span>
                      ) : null}
                      {record.conflict.state !== "none_known" ? (
                        <p className="mt-2 text-xs text-amber">
                          {t("conflicts")}
                          {": "}
                          {t(`state.${record.conflict.state}`)}
                        </p>
                      ) : null}
                    </td>
                    <td className="p-3 align-top">
                      <KnowledgeOwner
                        owner={record.owner}
                        projectName={
                          ownerProjectNames.get(
                            knowledgeOwnerValue(record.owner),
                          ) ?? null
                        }
                      />
                    </td>
                    <td className="p-3 align-top">
                      {t(`state.${record.basis}`)}
                    </td>
                    <td className="p-3 align-top">
                      {t(`state.${record.confirmationState}`)}
                    </td>
                    <td className="p-3 align-top">
                      {t(`state.${record.freshnessState}`)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <CursorPager
        firstHref={
          cursor.present
            ? knowledgeContinuationHref("/knowledge", query)
            : undefined
        }
        labels={{
          ariaLabel: t("title"),
          first: tCommon("firstPage"),
          next: tCommon("nextPage"),
          pageExpired: tCommon("pageExpired"),
        }}
        nextHref={
          page?.nextCursor
            ? knowledgeContinuationHref("/knowledge", query, page.nextCursor)
            : undefined
        }
        pageExpired={page === null}
      />
    </>
  );
}
