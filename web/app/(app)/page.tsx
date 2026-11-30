import type { ActivityRowLabels } from "@/components/activity/activity-row-list";
import type { NowTilesLabels } from "@/components/attention/now-tiles";
import type { WorkRowsLabels } from "@/components/work/work-rows-table";
import type { WorkInFlightStage } from "@/lib/work/stage";
import type { ActivityFeedRow } from "@/lib/queries/activity-feed";
import type { DecisionItem } from "@/lib/queries/decisions";
import type { WorkTableRow } from "@/lib/queries/work-table";
import type { Metadata } from "next";
import type { ReactElement, ReactNode } from "react";

import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";

import { ActivityRowList } from "@/components/activity/activity-row-list";
import { DecisionSections } from "@/components/inbox/decision-sections";
import { EmptyState } from "@/components/portfolio/empty-state";
import { HitlPanel } from "@/components/inbox/hitl-panel";
import { NowTiles } from "@/components/attention/now-tiles";
import { RunRecoverActions } from "@/components/runs/run-recover-actions";
import { OnboardingChecklist } from "@/components/portfolio/onboarding-checklist";
import { PageHeader } from "@/components/ui/page-header";
import { WorkRowsTable } from "@/components/work/work-rows-table";
import {
  ACTIVITY_FEED_KINDS,
  getCrossProjectActivityFeed,
} from "@/lib/queries/activity-feed";
import { buildActivityRowLabels } from "@/lib/activity/activity-row-labels";
import { getDb } from "@/lib/db/client";
import {
  getCurrentReviewRefusals,
  getDeskAutonomousDecisions,
} from "@/lib/queries/autonomous-completion";
import { getOpenWaitLabels } from "@/lib/waits/attention";
import { buildWorkRowsLabels } from "@/lib/work/work-row-labels";
import { countWorkInFlightByStage } from "@/lib/work/stage-counts";
import { getActivityCursor } from "@/lib/queries/activity-cursor";
import { getDeskSpaceSummaries } from "@/lib/spaces/overview";
import {
  decisionQueueReadsRepoFiles,
  getDecisionsQueue,
} from "@/lib/queries/decisions";
import { getPortfolio } from "@/lib/queries/portfolio";
import { getWorkTable } from "@/lib/queries/work-table";
import {
  groupWorkTableRows,
  normalizeDeskStageFilter,
} from "@/lib/work/work-table-view";
import { isWorkInFlight, WORK_IN_FLIGHT_STAGES } from "@/lib/work/stage";
import { requireActiveSession } from "@/lib/authz";
import { runReviewHref } from "@/lib/runs/run-query-state";
import { splitAtCursor } from "@/lib/activity/activity-view";

/**
 * The Desk (`NAV-01`, ADR-172 D1; ADR-174) — `/`.
 *
 * It COMPOSES. Every number comes from a read model this milestone already
 * shipped, and every region renders through the component the owning surface
 * renders: `DecisionSections` + `HitlInboxList` from `/inbox`, `WorkRowsTable`
 * from `/work`, `ActivityRowList` from `/activity`. A second copy of any of them
 * would drift, which is the failure ADR-172 D1 exists to prevent.
 *
 * ADR-174 adds the rule the composition alone did not give: ONE OBJECT PER WORK
 * ITEM. The Now strip is a summary of the work table rather than a second
 * population beside it, so its five numbers are counted from the same rows.
 *
 * It adds NO mutation path: the inline actions on a decision card post to the
 * same promote / recover / discard routes `/inbox` uses.
 */

/** How much of each region the Desk shows before deferring to its full surface. */
const DESK_WORK_ROWS = 12;
const DESK_ACTIVITY_ROWS = 12;
const DESK_ENGINE_DECISIONS = 5;
/** How much of a running row's history its panel shows before deferring. */
const DESK_PANEL_EVENTS = 5;

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("desk");

  return { title: t("title") };
}

export default async function DeskPage({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [
    params,
    t,
    tInbox,
    tPortfolio,
    tStage,
    tWork,
    tActivity,
    tSpaces,
    locale,
  ] = await Promise.all([
    searchParams,
    getTranslations("desk"),
    getTranslations("inbox"),
    getTranslations("portfolio"),
    getTranslations("workStage"),
    getTranslations("work"),
    getTranslations("activityFeed"),
    getTranslations("spaces"),
    getLocale(),
  ]);

  // ADR-169 D8/ATN-05: `getDecisionsQueue` is the ONE canonical queue, and it is
  // React-`cache`d — so the rail badge, `/inbox` and this page are the same
  // computation rather than three free to disagree.
  const [portfolio, queue, table, feed, cursor, deskSpaces] = await Promise.all(
    [
      getPortfolio(user.id, user.role),
      getDecisionsQueue(user.id, user.role),
      getWorkTable({ id: user.id, role: user.role }),
      getCrossProjectActivityFeed({ id: user.id, role: user.role }),
      getActivityCursor(user.id),
      getDeskSpaceSummaries(getDb(), user),
    ],
  );

  const now = new Date();
  // Flagged tasks and addressed clarifications retain direct action cards.
  const heldItems = queue.items.filter(
    (item) => item.kind === "flagged" || item.kind === "clarification",
  );
  const hasProjects = portfolio.projects.length > 0;
  const inFlight = table.rows.filter((row) => isWorkInFlight(row.stage));
  // REQ-D2: counted over EVERY in-flight row, before the filter and before the
  // slice. A strip counted later would answer "what is on this page" while
  // claiming to answer "what is in flight".
  const stageCounts = countWorkInFlightByStage(inFlight);
  const activeStage = normalizeDeskStageFilter(params);
  // REQ-D3: the filter narrows BEFORE the slice, so `?stage=Crashed` shows the
  // first 12 crashed rows rather than the crashed rows among the first 12.
  const visible =
    activeStage === null
      ? inFlight
      : inFlight.filter((row) => row.stage === activeStage);
  const shownRows = visible.slice(0, DESK_WORK_ROWS);
  const [reviewRefusals, waitConditions, tAutonomy, tWait, engineDecisions] =
    await Promise.all([
      getCurrentReviewRefusals(
        getDb(),
        shownRows.flatMap((row) =>
          row.stage === "Review" && row.runId ? [row.runId] : [],
        ),
      ),
      getOpenWaitLabels(
        getDb(),
        shownRows.flatMap((row) =>
          row.runStatus === "Waiting" && row.runId ? [row.runId] : [],
        ),
      ),
      getTranslations("runAutonomy"),
      getTranslations("flowWait"),
      getDeskAutonomousDecisions(getDb(), user, DESK_ENGINE_DECISIONS),
    ]);
  const workGroups = groupWorkTableRows(shownRows, "project");
  // REQ-D15: the row -> decision join, on `runId`, built from the queue this
  // page ALREADY loads. `getWorkTable` is untouched — a read-model change here
  // would have been the tell that the merge was really a rewrite.
  const decisionByRunId = new Map<string, DecisionItem>(
    queue.items.flatMap((item) =>
      item.runId === null ? [] : [[item.runId, item] as const],
    ),
  );
  const activityLabels: ActivityRowLabels = buildActivityRowLabels(
    tActivity,
    ACTIVITY_FEED_KINDS,
  );
  const panels: Record<string, ReactNode> = {};

  for (const row of shownRows) {
    const refusal = row.runId ? reviewRefusals.get(row.runId) : undefined;
    const condition = row.runId ? waitConditions.get(row.runId) : undefined;
    const panel = deskRowPanel({
      row,
      waitingFor: condition
        ? tWait("waitingFor", {
            condition: condition.name ?? tWait(`kind.${condition.kind}`),
          })
        : null,
      engineRefusal:
        refusal && tAutonomy.has(`reason.${refusal}`)
          ? tAutonomy(`reason.${refusal}`)
          : null,
      decision:
        row.runId === null ? null : (decisionByRunId.get(row.runId) ?? null),
      events: feed.rows.filter((event) => event.runId === row.runId),
      canAct: user.role !== "viewer",
      canReadRepoFiles: decisionQueueReadsRepoFiles(),
      currentUserId: user.id,
      activityLabels,
      reviewLabel: tInbox("decisions.review"),
      noEventsLabel: t("panelNoEvents"),
      locale,
      now,
    });

    if (panel !== null) panels[row.taskId] = panel;
  }
  const activity = splitAtCursor(
    feed.rows.slice(0, DESK_ACTIVITY_ROWS),
    cursor,
  );

  // The strip reads the SAME `workStage` namespace the row chips read, so a
  // tile and the rows it filters to can never name their stage differently.
  const nowLabels: NowTilesLabels = {
    heading: t("nowLabel"),
    names: Object.fromEntries(
      WORK_IN_FLIGHT_STAGES.map((stage) => [stage, tStage(stage)]),
    ) as Record<WorkInFlightStage, string>,
  };
  const workLabels: WorkRowsLabels = buildWorkRowsLabels(tWork, tStage);

  return (
    <div className="flex w-full flex-col gap-7">
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("title")}
        below={
          deskSpaces.length > 0 ? (
            <nav
              aria-label={tSpaces("deskStripTitle")}
              className="flex flex-wrap items-center gap-2 pt-1"
              data-testid="desk-spaces-strip"
            >
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                {tSpaces("deskStripTitle")}
              </span>
              {deskSpaces.map((space) => (
                <Link
                  key={space.id}
                  className="inline-flex items-center gap-1.5 rounded-full border border-line bg-paper px-2.5 py-1 text-xs font-medium text-ink no-underline hover:border-amber hover:bg-ivory"
                  href={`/spaces/${space.id}`}
                  prefetch={false}
                >
                  <span>{space.name}</span>
                  <span className="font-mono text-[10px] text-mute">
                    {space.visibleProjectCount}
                  </span>
                </Link>
              ))}
            </nav>
          ) : null
        }
      />

      <NowTiles
        activeStage={activeStage}
        counts={stageCounts}
        labels={nowLabels}
        locale={locale}
      />

      {hasProjects ? null : (
        <div className="flex flex-col gap-5" data-testid="desk-empty">
          <p className="m-0 text-[13.5px] text-mute">{t("emptyLead")}</p>
          <OnboardingChecklist
            labels={{
              connected: tPortfolio("onboardingConnected"),
              flowReady: tPortfolio("onboardingFlowReady"),
              taskLaunched: tPortfolio("onboardingTaskLaunched"),
              title: tPortfolio("onboardingTitle"),
            }}
            progress={portfolio.onboarding}
          />
          <EmptyState canCreate={user.role === "admin"} />
        </div>
      )}

      {/*
        REQ-D21: ONE column at EVERY width, so the rendered order IS the source
        order and the two cannot disagree. The previous cut kept a second
        desktop arrangement in explicit grid coordinates — two layouts to keep
        true at once — and removing the Decisions region removed the reason for
        the second one.

        Order: header, strip, work, Held, activity.
      */}
      <DeskRegion
        action={{ href: "/work", label: t("workAll") }}
        count={{
          value: visible.length,
          label: t("workCount").replace("$count", String(visible.length)),
        }}
        testid="desk-work"
        title={t("workTitle")}
      >
        {visible.length === 0 ? (
          <DeskEmpty
            clear={
              activeStage === null
                ? undefined
                : { href: "/", label: t("workClearFilter") }
            }
            testid={
              activeStage === null ? "desk-work-empty" : "desk-work-filtered"
            }
            text={
              activeStage === null
                ? t("workEmpty")
                : t("workEmptyFiltered").replace("$stage", tStage(activeStage))
            }
          />
        ) : (
          <WorkRowsTable
            expandable
            groupBy="project"
            groups={workGroups}
            labels={workLabels}
            locale={locale}
            now={now}
            panels={panels}
          />
        )}
      </DeskRegion>
      {/* ADR-174 D2: the Decisions region is GONE. Three of its four
          populations were the work table under another name — `hitl`,
          `crashed` and `promotable` all map onto `WORK_IN_FLIGHT_STAGES`
          members — and they now ride on the row itself.

          `Held` is the exception that proves the rule: `WORK_BACKLOG_STAGES`,
          not in flight, so no row carries it. It keeps a region. */}
      {heldItems.length > 0 ? (
        <div data-testid="desk-held">
          <DecisionSections
            items={heldItems}
            labels={{
              promotableTitle: tInbox("decisions.promotableTitle"),
              crashedTitle: tInbox("decisions.crashedTitle"),
              flaggedTitle: tInbox("decisions.flaggedTitle"),
              clarificationTitle: tInbox("decisions.clarificationTitle"),
              operationalTitle: tInbox("decisions.operationalTitle"),
              waitTitle: tInbox("decisions.waitTitle"),
              waitOverdue: tInbox("decisions.waitOverdue"),
              waitHandoff: tInbox("decisions.waitHandoff"),
              review: tInbox("decisions.review"),
              openTask: tInbox("decisions.openTask"),
              stage: workLabels.stage,
            }}
          />
        </div>
      ) : null}

      <DeskRegion
        action={{ href: "/activity", label: t("activityAll") }}
        testid="desk-activity"
        title={t("activityTitle")}
      >
        {engineDecisions.length > 0 ? (
          <section
            aria-labelledby="desk-engine-decisions"
            className="flex flex-col gap-2"
          >
            <h3
              className="m-0 text-sm font-semibold text-ink"
              id="desk-engine-decisions"
            >
              {tAutonomy("title")}
            </h3>
            <ul className="m-0 rounded-lg border border-line p-0">
              {engineDecisions.map((decision) => (
                <li
                  key={decision.id}
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-line px-3 py-2 text-[12.5px] last:border-b-0"
                >
                  <span className="font-semibold text-ink">
                    {`${tAutonomy(`action.${decision.action}`)} · ${tAutonomy(`phase.${decision.phase}`)}`}
                  </span>
                  <span className="text-ink-2">
                    {tActivity("actor.system")}
                  </span>
                  <Link
                    className="text-ink underline underline-offset-2"
                    href={`/runs/${decision.runId}`}
                  >
                    {decision.taskTitle ?? decision.projectName}
                  </Link>
                  {tAutonomy.has(`reason.${decision.reason}`) ? (
                    <span className="text-mute">
                      {tAutonomy(`reason.${decision.reason}`)}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {activity.unread.length + activity.seen.length === 0 ? (
          <DeskEmpty text={t("activityEmpty")} />
        ) : (
          <ActivityRowList
            divider={activity.divider}
            labels={activityLabels}
            locale={locale}
            now={now}
            seen={activity.seen}
            unread={activity.unread}
          />
        )}
      </DeskRegion>
    </div>
  );
}

/**
 * `REQ-D14` — panel content resolves BY STAGE, and adds no mutation path.
 *
 * `Review` is a LINK, never an inline promote: the drift-guarded reviewed target
 * commit exists only on the run's own review surface, so promoting from here
 * would be promoting something the reader never saw.
 *
 * Every arm renders through the component the owning surface renders — the
 * extracted `HitlPanel` that `/inbox` is now built on, `RunRecoverActions` from
 * the run surface, `ActivityRowList` from `/activity`.
 */
function deskRowPanel({
  row,
  waitingFor,
  engineRefusal,
  decision,
  events,
  canAct,
  canReadRepoFiles,
  currentUserId,
  activityLabels,
  reviewLabel,
  noEventsLabel,
  locale,
  now,
}: {
  row: WorkTableRow;
  waitingFor: string | null;
  engineRefusal: string | null;
  decision: DecisionItem | null;
  events: ActivityFeedRow[];
  canAct: boolean;
  canReadRepoFiles: boolean;
  currentUserId: string;
  activityLabels: ActivityRowLabels;
  reviewLabel: string;
  noEventsLabel: string;
  locale: string;
  now: Date;
}): ReactNode {
  if (waitingFor)
    return (
      <DeskPanelFrame>
        <p className="m-0 text-[12.5px] text-mute">{waitingFor}</p>
      </DeskPanelFrame>
    );

  if (row.stage === "WaitingOnHuman" && decision?.kind === "hitl") {
    return (
      <HitlPanel
        expanded
        canAct={canAct}
        canReadRepoFiles={canReadRepoFiles}
        currentUserId={currentUserId}
        item={decision.hitl}
      />
    );
  }

  if (row.stage === "Review" && row.runId !== null) {
    return (
      <DeskPanelFrame>
        {engineRefusal && (
          <p className="mb-2 text-[12.5px] text-mute">{engineRefusal}</p>
        )}
        <Link
          className="inline-flex h-8 items-center rounded-[10px] border border-line bg-ivory px-3 text-[12.5px] font-semibold text-ink no-underline"
          href={runReviewHref(row.runId)}
        >
          {reviewLabel}
        </Link>
      </DeskPanelFrame>
    );
  }

  if (row.stage === "Crashed" && decision?.kind === "crashed") {
    return (
      <DeskPanelFrame>
        <RunRecoverActions
          canRecover={decision.crashed.action === "recover"}
          runId={decision.crashed.runId}
        />
      </DeskPanelFrame>
    );
  }

  if (row.stage === "Executing" || row.stage === "Queued") {
    // ALWAYS a panel, never `null`. The events come from the cross-project feed
    // this page already loads, which is capped — so a run whose events fall
    // outside that window would otherwise lose its expand affordance entirely,
    // and which rows are expandable would depend on OTHER projects' activity.
    // That degrades exactly under the growth ADR-174 optimizes for. The
    // affordance is therefore stable and the panel says when it has nothing.
    return (
      <DeskPanelFrame>
        {events.length === 0 ? (
          <p className="m-0 text-[12.5px] text-mute">{noEventsLabel}</p>
        ) : (
          <ActivityRowList
            divider={false}
            labels={activityLabels}
            locale={locale}
            now={now}
            seen={events.slice(0, DESK_PANEL_EVENTS)}
            unread={[]}
          />
        )}
      </DeskPanelFrame>
    );
  }

  return null;
}

function DeskPanelFrame({ children }: { children: ReactNode }): ReactElement {
  return <div className="px-4 py-3.5">{children}</div>;
}

function DeskRegion({
  title,
  count,
  action,
  testid,
  children,
}: {
  title: string;
  count?: { value: number; label: string };
  action: { href: string; label: string };
  testid: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section
      aria-label={title}
      className="flex min-w-0 flex-col gap-3.5"
      data-testid={testid}
    >
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 className="m-0 inline-flex items-center gap-2.5 font-sans text-sm font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-amber before:content-['']">
          {title}
        </h2>
        {count ? (
          <>
            {/* A BARE number, with the phrase as an `sr-only` sibling. The rail
                badge learned this the hard way in Phase 5: a testid whose text
                is "3 blocked on you" cannot be read with `Number(...)`, and the
                equality assertion against the badge is the whole point. */}
            <span
              aria-hidden="true"
              className="font-mono text-[11px] text-mute"
              data-testid={`${testid}-count`}
            >
              {count.value}
            </span>
            <span className="sr-only">{count.label}</span>
          </>
        ) : null}
        <Link
          className="ml-auto font-mono text-[11px] text-mute no-underline hover:text-ink"
          href={action.href}
        >
          {action.label}
        </Link>
      </div>
      {children}
    </section>
  );
}

function DeskEmpty({
  text,
  clear,
  testid,
}: {
  text: string;
  clear?: { href: string; label: string };
  testid?: string;
}): ReactElement {
  return (
    <p
      className="m-0 flex flex-col items-center gap-2 rounded-[14px] border border-line bg-paper px-4 py-6 text-center text-[13px] text-mute"
      data-testid={testid}
    >
      {text}
      {clear ? (
        <Link
          className="font-mono text-[11px] text-mute underline hover:text-ink"
          href={clear.href}
        >
          {clear.label}
        </Link>
      ) : null}
    </p>
  );
}
