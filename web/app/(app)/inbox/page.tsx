import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import { SpaceAttentionList } from "@/components/spaces/space-attention-list";
import { listSpacePendingDecisions } from "@/lib/spaces/attention";
import { DecisionSections } from "@/components/inbox/decision-sections";
import { HitlInboxList } from "@/components/inbox/hitl-inbox-list";
import { ProposalReviews } from "@/components/inbox/proposal-reviews";
import { InboxPanel } from "@/components/portfolio/inbox-panel";
import { PageHeader } from "@/components/ui/page-header";
import { buildWorkStageLabels } from "@/lib/work/work-row-labels";
import { requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import {
  decisionQueueReadsRepoFiles,
  getDecisionsQueue,
  hitlDecisionsOf,
} from "@/lib/queries/decisions";
import { getInboxItems, getUnreadInboxCount } from "@/lib/queries/inbox";
import { getDb } from "@/lib/db/client";
import {
  readProposalReviewPage,
  parseReviewFilters,
  parseReviewSelector,
} from "@/lib/queries/knowledge-memory-reviews";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("inbox");

  return { title: t("title") };
}

export default async function InboxPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("inbox");
  const tp = await getTranslations("portfolio");
  const tSpaces = await getTranslations("spaces");
  const tStage = await getTranslations("workStage");
  const {
    proposalId,
    proposalKind,
    kind,
    projectId,
    companyId,
    agentId,
    cursor: rawCursor,
    view,
  } = await searchParams;
  const cursor = parseBrowserPageCursor(rawCursor);
  const { limit, ...reviewFilters } = parseReviewFilters({
    kind,
    projectId,
    companyId,
    agentId,
    cursor: cursor.value,
    view,
  });
  const initialReview =
    proposalId === undefined
      ? undefined
      : parseReviewSelector({ kind: proposalKind ?? kind, id: proposalId });

  // ADR-169 D8/ATN-05: the ONE canonical queue. Its `count` is the number the
  // rail badge shows — React-`cache`d, so this is the same computation, not a
  // second one free to disagree with it.
  const [
    inboxItems,
    unreadInbox,
    queue,
    { page: reviews, pageExpired },
    spaceDecisions,
  ] = await Promise.all([
    getInboxItems(user.id, user.role),
    // The notifications panel's own population — unread mentions and comments,
    // which are `updates`, not `decisions`. Keeping them separate is the point.
    getUnreadInboxCount(user.id, user.role),
    getDecisionsQueue(user.id, user.role),
    readProposalReviewPage(
      getDb(),
      user.id,
      { ...reviewFilters, limit },
      cursor,
    ),
    listSpacePendingDecisions(getDb(), user),
  ]);
  const decisions = queue.count;
  // ATN-01: the HITL cards come from the queue the count is the length of, not
  // from a second, wider query printing its own number beside it.
  const hitlItems = hitlDecisionsOf(queue.items);
  const stageLabels = buildWorkStageLabels(tStage);

  return (
    <div className="w-full">
      <PageHeader
        className="mb-7"
        eyebrow={t("eyebrow")}
        subtitle={t("subtitle", { count: decisions })}
        title={t("title")}
      />

      <div className="mb-8">
        <ProposalReviews
          key={JSON.stringify([reviewFilters, initialReview])}
          filters={reviewFilters}
          initial={initialReview}
          page={reviews}
          pageExpired={pageExpired}
        />
      </div>
      <SpaceAttentionList
        heading={tSpaces("initiative.decisions")}
        items={spaceDecisions}
      />
      {decisions === 0 &&
      spaceDecisions.length === 0 &&
      unreadInbox === 0 &&
      reviews.items.length === 0 &&
      kind === undefined ? (
        <div className="rounded-[14px] border border-line bg-paper px-6 py-12 text-center text-[13.5px] text-mute">
          {t("empty")}
        </div>
      ) : (
        <div className="flex flex-col gap-8">
          {hitlItems.length > 0 ? (
            <section aria-label={tp("inboxAriaLabel")}>
              <h2 className="mb-3.5 inline-flex items-center gap-2.5 font-sans text-sm font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-amber before:content-['']">
                {t("needsActionTitle", { count: hitlItems.length })}
              </h2>
              <HitlInboxList
                canAct
                canReadRepoFiles={decisionQueueReadsRepoFiles()}
                currentUserId={user.id}
                items={hitlItems}
              />
            </section>
          ) : null}

          <DecisionSections
            items={queue.items}
            labels={{
              promotableTitle: t("decisions.promotableTitle"),
              crashedTitle: t("decisions.crashedTitle"),
              flaggedTitle: t("decisions.flaggedTitle"),
              clarificationTitle: t("decisions.clarificationTitle"),
              operationalTitle: t("decisions.operationalTitle"),
              waitTitle: t("decisions.waitTitle"),
              waitOverdue: t("decisions.waitOverdue"),
              waitHandoff: t("decisions.waitHandoff"),
              review: t("decisions.review"),
              openTask: t("decisions.openTask"),
              stage: stageLabels,
            }}
          />

          {unreadInbox > 0 ? (
            <InboxPanel
              count={unreadInbox}
              items={inboxItems}
              labels={{
                title: tp("notifTitle"),
                ariaLabel: tp("notifAriaLabel"),
                readAll: tp("notifReadAll"),
                readAllBusy: tp("notifReadAllBusy"),
                empty: tp("notifEmpty"),
                company: t("company"),
                run: t("resultRun"),
                eventKind: {
                  comment_added: tp("notifKind.commentAdded"),
                  task_mentioned: tp("notifKind.taskMentioned"),
                  assignment_result_available: t("resultAvailable"),
                  stand_incident_opened: t("standIncidentOpened"),
                  stand_incident_resolved: t("standIncidentResolved"),
                },
              }}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
