import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import { PencilSquareIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { CursorPager } from "@/components/navigation/cursor-pager";
import {
  KnowledgeActor,
  KnowledgeDate,
  KnowledgeEvidence,
  KnowledgeHeader,
  KnowledgeOwner,
  KnowledgeStatusBadge,
  KnowledgeUnavailable,
  knowledgePanelClass,
  resolveKnowledgeStatusBadge,
} from "@/components/brain/knowledge-view";
import {
  KnowledgeConfirmation,
  KnowledgeRecordActions,
} from "@/components/brain/knowledge-decision-controls";
import { buttonRecipe, FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import {
  WorkspaceConnections,
  WorkspaceNoteBody,
} from "@/components/brain/workspace-note-body";
import { requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { getDb } from "@/lib/db/client";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { directKnowledgeRequiresReview } from "@/lib/brain/knowledge-owner-selection";
import { listKnowledgeRevisions } from "@/lib/brain/knowledge-revisions";
import {
  readKnowledgeInlineTargets,
  traverseKnowledgeConnections,
} from "@/lib/brain/knowledge-navigation";
import { getKnowledgeConflictsPage } from "@/lib/brain/knowledge-conflicts";
import {
  knowledgeRecordActions,
  knowledgeReferenceView,
  readKnowledgeProvenanceMap,
} from "@/lib/brain/knowledge-ui";
import {
  knowledgeRecordSelector,
  requireKnowledgeQueryKeys,
} from "@/lib/brain/knowledge-url";
import { knowledgePageParams } from "@/lib/brain/knowledge-page-query";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("title") };
}

export default async function KnowledgeRecordPage({
  params,
  searchParams,
}: {
  params: Promise<{ recordId: string }>;
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const common = await getTranslations("common");
  const { recordId } = await params;
  const query = knowledgePageParams(await searchParams, [
    "conflictCursor",
    "revisionCursor",
    "inCursor",
    "outCursor",
  ]);

  const filters = new URLSearchParams(query);

  filters.delete("conflictCursor");
  filters.delete("revisionCursor");
  filters.delete("inCursor");
  filters.delete("outCursor");
  requireKnowledgeQueryKeys(filters, ["revision", "history"]);
  const selector = knowledgeRecordSelector(recordId, query.get("revision"));
  const conflictCursor = parseBrowserPageCursor(query.getAll("conflictCursor"));
  const revisionCursor = parseBrowserPageCursor(query.getAll("revisionCursor"));
  const inCursor = parseBrowserPageCursor(query.getAll("inCursor"));
  const outCursor = parseBrowserPageCursor(query.getAll("outCursor"));
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();

  const view = await knowledgeReferenceView(async () => {
    const record = await getKnowledgeRecord(db, principal, selector);
    const [
      actions,
      conflicts,
      history,
      provenanceMap,
      incoming,
      outgoing,
      inlineTargets,
    ] = await Promise.all([
      knowledgeRecordActions(db, principal, record.owner, recordId),
      readBrowserCursorPage(conflictCursor, () =>
        getKnowledgeConflictsPage(
          db,
          principal,
          { recordId, revision: record.revision },
          { limit: 20, cursor: conflictCursor.value },
        ),
      ),
      readBrowserCursorPage(revisionCursor, () =>
        listKnowledgeRevisions(db, principal, recordId, {
          limit: 20,
          cursor: revisionCursor.value,
        }),
      ),
      readKnowledgeProvenanceMap(db, [
        { id: record.id, revision: record.revision },
      ]),
      readBrowserCursorPage(inCursor, () =>
        traverseKnowledgeConnections(db, principal, {
          recordId,
          revision: record.revision,
          direction: "in",
          linksOnly: true,
          limit: 50,
          cursor: inCursor.value,
        }),
      ),
      readBrowserCursorPage(outCursor, () =>
        traverseKnowledgeConnections(db, principal, {
          recordId,
          revision: record.revision,
          direction: "out",
          limit: 50,
          cursor: outCursor.value,
        }),
      ),
      readKnowledgeInlineTargets(db, user.id, {
        recordId,
        revision: record.revision,
      }),
    ]);

    return {
      record,
      actions,
      conflicts,
      history,
      provenanceMap,
      incoming,
      outgoing,
      inlineTargets,
    };
  });

  if (view.state === "unavailable") return <KnowledgeUnavailable />;
  const {
    record,
    actions,
    conflicts,
    history,
    provenanceMap,
    incoming,
    outgoing,
    inlineTargets,
  } = view.value;
  const statusBadge = resolveKnowledgeStatusBadge({
    freshnessState: record.freshness.state,
    confirmationState: record.confirmation.state,
    provenance: provenanceMap.get(record.id) ?? null,
  });
  const isHistorical = query.has("revision");
  const canDirectEdit =
    !isHistorical &&
    !record.assertionTruncated &&
    actions.propose &&
    (!directKnowledgeRequiresReview(record.owner, record.kind) ||
      actions.review);
  const canToggleFreshness =
    !isHistorical && (actions.propose || actions.review);
  const path = `/knowledge/${encodeURIComponent(recordId)}`;
  const cursorHref = (
    key: "revisionCursor" | "conflictCursor" | "inCursor" | "outCursor",
    cursor?: string,
  ) => {
    const next = new URLSearchParams(query);
    const revisionHistory = key === "revisionCursor";

    if (cursor) next.set(key, cursor);
    else next.delete(key);
    if (revisionHistory) next.set("history", "open");

    const section = revisionHistory
      ? "revisions"
      : key === "conflictCursor"
        ? "conflicts"
        : "connections";

    return `${path}${next.size ? `?${next}` : ""}#${section}`;
  };

  return (
    <>
      <KnowledgeHeader activeTab="browse" title={record.title}>
        <KnowledgeRecordActions
          canEdit={canDirectEdit}
          canToggleFreshness={canToggleFreshness}
          record={record}
        />
        {actions.propose && !record.assertionTruncated && !isHistorical ? (
          <Link
            className={buttonRecipe({ size: "sm", variant: "primary" })}
            href={`/knowledge/${encodeURIComponent(recordId)}/correct`}
          >
            <PencilSquareIcon
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0"
            />
            {t("correct")}
          </Link>
        ) : null}
      </KnowledgeHeader>
      <details
        className={`${knowledgePanelClass} mb-5`}
        id="revisions"
        open={
          query.has("revisionCursor") ||
          query.get("history") === "open" ||
          undefined
        }
      >
        <summary className="cursor-pointer text-[13px] font-semibold text-ink">
          {t("recordRevisions")}
        </summary>
        <ul className="mt-3 space-y-1 text-[12.5px]">
          {history?.items.map((entry) => (
            <li key={entry.revision}>
              <Link
                aria-current={
                  entry.revision === record.revision ? "page" : undefined
                }
                className="underline-offset-2 hover:underline"
                href={entry.href}
              >
                <span className="font-mono text-[11.5px] text-mute">
                  r{entry.revision}
                </span>{" "}
                · {entry.title}
              </Link>
            </li>
          ))}
        </ul>
        <CursorPager
          className="mt-3"
          firstHref={
            query.has("revisionCursor")
              ? cursorHref("revisionCursor")
              : undefined
          }
          labels={{
            ariaLabel: t("recordRevisions"),
            first: common("firstPage"),
            next: common("nextPage"),
            pageExpired: common("pageExpired"),
          }}
          nextHref={
            history?.nextCursor
              ? cursorHref("revisionCursor", history.nextCursor)
              : undefined
          }
          pageExpired={history === null}
        />
      </details>
      {query.has("revision") ? (
        <p className={`${knowledgePanelClass} mb-5 text-[12.5px]`}>
          {t("historical")}{" "}
          <Link
            className="font-medium text-amber underline-offset-2 hover:underline"
            href={`/knowledge/${encodeURIComponent(recordId)}`}
          >
            {t("currentRecord")}
          </Link>
        </p>
      ) : null}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-5">
          <section className={knowledgePanelClass}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold text-ink">{t("assertion")}</h2>
              <KnowledgeStatusBadge
                label={t(`disclosure.badge.${statusBadge}`)}
                status={statusBadge}
              />
            </div>
            {record.path && (
              <p className="mb-3 font-mono text-xs text-mute">{record.path}</p>
            )}
            <WorkspaceNoteBody
              markdown={record.assertion}
              outgoing={inlineTargets}
            />
            {!!record.tags?.length && (
              <ul className="mt-3 flex flex-wrap gap-1.5">
                {record.tags.map((tag) => (
                  <li key={tag}>
                    <Link
                      className={buttonRecipe({
                        size: "sm",
                        variant: "secondary",
                      })}
                      href={`/knowledge?${new URLSearchParams({ tag })}`}
                    >
                      #{tag}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {record.editReason ? (
              <dl className="mt-3 text-sm">
                <dt className={FIELD_LABEL_CLASS}>
                  {t("directEditor.reasonLabel")}
                </dt>
                <dd className="whitespace-pre-wrap break-words text-ink">
                  {record.editReason}
                </dd>
              </dl>
            ) : null}
            {record.assertionTruncated ? (
              <p className="mt-2 text-[12px] text-mute">
                {t("previewTruncated")}
              </p>
            ) : null}
            <dl className="mt-5 grid gap-4 border-t border-line pt-4 text-[12.5px] sm:grid-cols-2">
              {[
                ["kind", t(`kindValue.${record.kind}`)],
                ["basis", t(`state.${record.basis}`)],
                ["confirmation", t(`state.${record.confirmation.state}`)],
                ["freshness", t(`state.${record.freshness.state}`)],
                [
                  "applicability",
                  record.freshness.applicability === "known"
                    ? t("known")
                    : t("unknown"),
                ],
                ["visibility", t(record.visibility)],
                ["lifecycle", t(`state.${record.lifecycle}`)],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt className={FIELD_LABEL_CLASS}>{t(label)}</dt>
                  <dd className="mt-1 font-medium text-ink">{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <div id="connections">
            <WorkspaceConnections
              incoming={incoming?.items ?? []}
              outgoing={outgoing?.items ?? []}
              sources={outgoing?.sources}
            />
            {(
              [
                ["inCursor", incoming],
                ["outCursor", outgoing],
              ] as const
            ).map(([key, result]) => {
              if (!result?.nextCursor && !query.has(key)) return null;

              return (
                <CursorPager
                  key={key}
                  firstHref={query.has(key) ? cursorHref(key) : undefined}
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
                    result?.nextCursor
                      ? cursorHref(key, result.nextCursor)
                      : undefined
                  }
                  pageExpired={result === null}
                />
              );
            })}
          </div>
          <KnowledgeEvidence evidence={record.evidence} />
          <section className={knowledgePanelClass}>
            <h2 className="mb-3 text-[14px] font-semibold text-ink">
              {t("limitations")}
            </h2>
            {record.limitations.length === 0 &&
            record.diagnostics.length === 0 &&
            record.missingEvidence.length === 0 ? (
              <p className="text-[12.5px] text-mute">{t("noLimitations")}</p>
            ) : (
              <ul className="list-inside list-disc space-y-2 text-[12.5px] text-mute">
                {record.limitations.map((item, index) => (
                  <li key={`limitation:${index}`}>{item}</li>
                ))}
                {record.diagnostics.map((code) => (
                  <li key={code}>{t(`diagnostic.${code}`)}</li>
                ))}
                {record.missingEvidence.map((item, index) => (
                  <li key={`missing:${index}`}>
                    {t(`state.${item.state}`)}: {item.reason}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className={knowledgePanelClass} id="conflicts">
            <h2 className="mb-3 text-[14px] font-semibold text-ink">
              {t("conflicts")}
            </h2>
            {conflicts === null ? null : conflicts.items.length === 0 ? (
              <p className="text-[12.5px] text-mute">{t("noConflicts")}</p>
            ) : (
              <ul className="space-y-2 text-[12.5px]">
                {conflicts.items.map((conflict) => (
                  <li key={conflict.edgeId}>
                    <Link
                      className="break-all font-medium text-amber underline-offset-2 hover:underline"
                      href={`/knowledge/${encodeURIComponent(conflict.reference.id)}?revision=${conflict.reference.revision}`}
                    >
                      {conflict.reference.id} · {t("revision")}{" "}
                      {conflict.reference.revision}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-[11.5px] text-mute">
              {t("conflictLimited")}
            </p>
            <CursorPager
              className="mt-3"
              firstHref={
                query.has("conflictCursor")
                  ? cursorHref("conflictCursor")
                  : undefined
              }
              labels={{
                ariaLabel: t("conflicts"),
                first: common("firstPage"),
                next: common("nextPage"),
                pageExpired: common("pageExpired"),
              }}
              nextHref={
                conflicts?.nextCursor
                  ? cursorHref("conflictCursor", conflicts.nextCursor)
                  : undefined
              }
              pageExpired={conflicts === null}
            />
          </section>
          {actions.confirm && !query.has("revision") ? (
            <section className={knowledgePanelClass}>
              <h2 className="mb-3 text-[14px] font-semibold text-ink">
                {t("confirmation")}
              </h2>
              <KnowledgeConfirmation
                key={`${record.revision}:${record.confirmation.decisionId}`}
                record={record}
              />
            </section>
          ) : null}
        </div>
        <aside className="min-w-0 space-y-5">
          <section className={knowledgePanelClass}>
            <h2 className="mb-3 text-[14px] font-semibold text-ink">
              {t("attribution")}
            </h2>
            <dl className="space-y-4 text-[12.5px]">
              <div>
                <dt className={FIELD_LABEL_CLASS}>{t("owner")}</dt>
                <dd className="mt-1">
                  <KnowledgeOwner owner={record.owner} />
                </dd>
              </div>
              <div>
                <dt className={FIELD_LABEL_CLASS}>{t("capturedAt")}</dt>
                <dd className="mt-1">
                  <KnowledgeDate value={record.freshness.capturedAt} />
                </dd>
              </div>
              <div>
                <dt className={FIELD_LABEL_CLASS}>{t("observedAt")}</dt>
                <dd className="mt-1">
                  <KnowledgeDate value={record.freshness.observedAt} />
                </dd>
              </div>
              <div>
                <dt className={FIELD_LABEL_CLASS}>{t("sourceAt")}</dt>
                <dd className="mt-1">
                  <KnowledgeDate value={record.freshness.sourceAt} />
                </dd>
              </div>
            </dl>
            <details
              className="mt-4 border-t border-line pt-3"
              data-testid="verification-details"
            >
              <summary className="cursor-pointer text-sm font-semibold text-ink">
                {t("verificationDetails")}
              </summary>
              <dl className="mt-3 space-y-3 text-sm">
                <div>
                  <dt className="text-mute">{t("identity")}</dt>
                  <dd className="break-all font-mono text-xs">{record.id}</dd>
                </div>
                <div>
                  <dt className="text-mute">{t("revision")}</dt>
                  <dd className="font-mono text-xs">{record.revision}</dd>
                </div>
                <div>
                  <dt className="text-mute">{t("submittedBy")}</dt>
                  <dd className="mt-1">
                    <KnowledgeActor actor={record.attribution} />
                  </dd>
                </div>
                {record.confirmation.decisionId ? (
                  <div>
                    <dt className="text-mute">{t("confirmationDecisionId")}</dt>
                    <dd className="break-all font-mono text-xs">
                      {record.confirmation.decisionId}
                    </dd>
                  </div>
                ) : null}
                {record.confirmation.confirmer ? (
                  <div>
                    <dt className="text-mute">{t("confirmedBy")}</dt>
                    <dd className="mt-1">
                      <KnowledgeActor actor={record.confirmation.confirmer} />
                    </dd>
                    <dt className="mt-2 text-mute">{t("policyVersion")}</dt>
                    <dd className="font-mono text-xs">
                      {record.confirmation.policyVersion}
                    </dd>
                  </div>
                ) : null}
                {record.evidence.some(
                  (entry) => "witness" in entry && entry.witness.sha256,
                ) ? (
                  <div>
                    <dt className="text-mute">{t("digest")}</dt>
                    <dd className="mt-1 space-y-1">
                      {record.evidence.map((entry, idx) =>
                        "witness" in entry && entry.witness.sha256 ? (
                          <div
                            key={`${entry.witness.id}:${idx}`}
                            className="break-all font-mono text-[11px] text-mute"
                          >
                            {entry.witness.sha256}
                          </div>
                        ) : null,
                      )}
                    </dd>
                  </div>
                ) : null}
              </dl>
            </details>
          </section>
        </aside>
      </div>
    </>
  );
}
