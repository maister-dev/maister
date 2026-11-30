import type { Metadata } from "next";
import type { ReactElement, ReactNode } from "react";

import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { Suspense } from "react";

import { FlightProgressSpine } from "@/components/board/flight-card";
import { HitlInboxGrid } from "@/components/inbox/hitl-inbox-list";
import { BoardDisclosure } from "@/components/product-workspace/board-disclosure";
import { DeferredProjectBoard } from "@/components/product-workspace/deferred-board";
import { SpaceOriginBar } from "@/components/spaces/space-origin-bar";
import {
  hasActiveGlobalRole,
  requireActiveSession,
  requireProjectAction,
} from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { getProductWorkOverview } from "@/lib/product-workspace/work-overview";
import { getHitlInbox } from "@/lib/queries/hitl";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import {
  getProjectSpaceOriginContext,
  listEnrollableProjects,
} from "@/lib/spaces/overview";
import { taskLaunchReasonKey } from "@/lib/tasks/launch-reason";
import { LocalTime } from "@/components/ui/local-time";

function WorkSection({
  label,
  empty,
  children,
}: {
  label: string;
  empty: string;
  children: readonly ReactNode[];
}): ReactElement {
  return (
    <section className="min-w-0 rounded-lg border border-line bg-paper p-3">
      <h2 className="mb-2 text-sm font-semibold">{label}</h2>
      {children.length ? (
        <ul className="grid gap-2">{children}</ul>
      ) : (
        <p className="text-xs text-mute">{empty}</p>
      )}
    </section>
  );
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("productWorkspace");

  return { title: t("projectWork") };
}

export default async function ProductProject({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ board?: string; fromSpace?: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [{ slug }, search, projects, t, tRun, tLaunch] = await Promise.all([
    params,
    searchParams,
    getVisibleProjects(user.id, user.role),
    getTranslations("productWorkspace"),
    getTranslations("run"),
    getTranslations("launch"),
  ]);
  const project = projects.find((candidate) => candidate.slug === slug);

  if (!project) notFound();
  const access = await requireProjectAction(project.id, "readBoard");
  const canAct = access.role !== "viewer";
  const canCreateSpace = hasActiveGlobalRole(user, "member");
  const db = getDb();
  const [overview, hitl, spaceOrigin, enrollableProjects] = await Promise.all([
    getProductWorkOverview(project.id),
    canAct
      ? getHitlInbox(project.id, {
          recipient: { kind: "user", userId: user.id },
        })
      : null,
    getProjectSpaceOriginContext(db, user, project.id, search.fromSpace),
    canCreateSpace ? listEnrollableProjects(db, user) : Promise.resolve([]),
  ]);
  const boardOpen = search.board === "open";

  return (
    <div className="grid gap-4 text-ink">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h1 className="m-0 text-2xl font-semibold">{project.name}</h1>
          <SpaceOriginBar
            canCreateSpace={canCreateSpace}
            enrollableProjects={enrollableProjects}
            fromSpaceId={spaceOrigin.originSpace?.id ?? null}
            mode="product"
            projectId={project.id}
            visibleSpaces={spaceOrigin.visibleSpaces}
          />
        </div>
        {canAct ? (
          <Link
            className="rounded-md border border-line px-3 py-2 text-sm"
            href={`/product/projects/${slug}/new`}
            prefetch={false}
          >
            {t("newChat")}
          </Link>
        ) : null}
      </header>
      {hitl && hitl.count > 0 ? (
        <section aria-label={t("needsInput")}>
          <h2 className="mb-2 text-sm font-semibold">{t("needsInput")}</h2>
          <HitlInboxGrid
            canAct={canAct}
            canReadRepoFiles={canAct}
            currentUserId={user.id}
            items={hitl.items.slice(0, 8)}
          />
        </section>
      ) : null}
      <div className="grid min-w-0 gap-3 lg:grid-cols-3">
        <WorkSection empty={t("noWork")} label={t("inProgress")}>
          {overview.inProgress.map((item) => (
            <li
              key={item.id}
              className="rounded-md border border-line-soft p-2 text-xs"
            >
              <Link
                className="block truncate font-semibold"
                href={item.href}
                prefetch={false}
              >
                {item.task}
              </Link>
              <p className="mb-1 text-mute">
                {tRun(`runStatus.${item.status}`)}
                {item.host ? ` · ${item.host}` : null}
              </p>
              {item.status === "HumanWorking" ? (
                <p className="text-accent-3">
                  {t("takeover", { owner: item.owner ?? t("unknownOwner") })}
                </p>
              ) : null}
              <FlightProgressSpine
                isNeeds={
                  item.status === "NeedsInput" ||
                  item.status === "NeedsInputIdle"
                }
                spine={item.progress.spine}
                stepLabel={item.progress.stepLabel}
              />
            </li>
          ))}
        </WorkSection>
        <WorkSection empty={t("noPending")} label={t("pending")}>
          {[
            ...overview.intents.map((item) => (
              <li
                key={item.id}
                className="rounded-md border border-line-soft p-2 text-xs"
              >
                <Link
                  className="block truncate font-semibold"
                  href={`/product/projects/${slug}/requests/${item.id}`}
                  prefetch={false}
                >
                  {item.task}
                </Link>
                {item.acceptedAt ? (
                  <LocalTime className="text-mute" iso={item.acceptedAt} />
                ) : null}
                <p className="text-mute">
                  {item.reason
                    ? tLaunch(taskLaunchReasonKey(item.reason))
                    : t("awaitingReservation")}
                </p>
              </li>
            )),
            ...overview.pending.map((item) => (
              <li
                key={item.id}
                className="rounded-md border border-line-soft p-2 text-xs"
              >
                <Link
                  className="block truncate font-semibold"
                  href={item.href}
                  prefetch={false}
                >
                  {item.task ?? item.conversationName ?? t("conversation")}
                </Link>
                <p className="text-mute">
                  {item.queueReason
                    ? tLaunch(taskLaunchReasonKey(item.queueReason))
                    : (item.host ?? t("awaitingPlacement"))}
                </p>
                {item.queueReason && item.host ? (
                  <p className="text-mute">{item.host}</p>
                ) : null}
              </li>
            )),
          ]}
        </WorkSection>
        <WorkSection empty={t("noAgents")} label={t("working")}>
          {overview.working.map((item) => (
            <li
              key={item.id}
              className="rounded-md border border-line-soft p-2 text-xs"
            >
              <Link
                className="block truncate font-semibold"
                href={item.href}
                prefetch={false}
              >
                {item.agent ??
                  item.task ??
                  item.conversationName ??
                  t("conversation")}
              </Link>
              {item.host ? <p className="text-mute">{item.host}</p> : null}
            </li>
          ))}
        </WorkSection>
      </div>
      <BoardDisclosure key={project.id} open={boardOpen}>
        {boardOpen ? (
          <Suspense
            fallback={
              <p className="text-xs text-mute" role="status">
                {t("boardLoading")}
              </p>
            }
          >
            <DeferredProjectBoard projectId={project.id} slug={project.slug} />
          </Suspense>
        ) : null}
      </BoardDisclosure>
    </div>
  );
}
