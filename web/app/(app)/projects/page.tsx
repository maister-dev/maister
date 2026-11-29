import type { Metadata } from "next";
import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { LiveTicker } from "@/components/chrome/live-ticker";
import { DensityToggle } from "@/components/portfolio/density-toggle";
import { EmptyState } from "@/components/portfolio/empty-state";
import { DecisionsSummary } from "@/components/portfolio/decisions-summary";
import { NewProjectTile } from "@/components/portfolio/new-project-tile";
import { OnboardingChecklist } from "@/components/portfolio/onboarding-checklist";
import { ProjectCard } from "@/components/portfolio/project-card";
import { PageHeader } from "@/components/ui/page-header";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { getDecisionsCount } from "@/lib/queries/decisions";
import {
  getCrossProjectHitlInbox,
  getPortfolio,
} from "@/lib/queries/portfolio";
import { getSpaceChipsByProjectId } from "@/lib/spaces/overview";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("portfolio");

  return { title: t("heading") };
}

export default async function PortfolioPage(): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("portfolio");
  const tInbox = await getTranslations("inbox");

  // ADR-169 D8/ATN-05: the ONE canonical number. React-`cache`d, so the layout's
  // badge and this headline are the same computation, not two that can disagree.
  const [portfolio, inbox, decisions] = await Promise.all([
    getPortfolio(user.id, user.role),
    getCrossProjectHitlInbox(user.id, user.role),
    getDecisionsCount(user.id, user.role),
  ]);
  const spaceChipsByProject =
    portfolio.projects.length > 0
      ? await getSpaceChipsByProjectId(
          getDb(),
          user,
          portfolio.projects.map((p) => p.id),
        )
      : new Map();
  const isEmpty = portfolio.projects.length === 0;

  return (
    <>
      <PageHeader
        actions={
          !isEmpty ? (
            <>
              <Link
                className="inline-flex h-[34px] items-center gap-2 rounded-full bg-amber px-4 text-[13px] font-semibold text-on-amber shadow-[0_8px_24px_-10px_var(--amber)] transition-[transform,background] hover:-translate-y-px hover:bg-amber-2"
                href="/scratch-runs/new"
              >
                <PlusIcon aria-hidden="true" className="h-4 w-4" />
                {t("launchScratch")}
              </Link>
              <DensityToggle
                comfyLabel={t("densityComfy")}
                compactLabel={t("densityCompact")}
                label={t("densityLabel")}
                listLabel={t("densityList")}
              />
            </>
          ) : undefined
        }
        className="mb-7"
        eyebrow={t("eyebrow", { projects: portfolio.projects.length })}
        subtitle={t("subheading", {
          projects: portfolio.projects.length,
          workspaces: portfolio.totalActiveWorkspaces,
          needs: decisions,
        })}
        title={t("heading")}
      />

      {isEmpty ? (
        <EmptyState canCreate={user.role === "admin"} />
      ) : (
        <>
          <LiveTicker>
            {t.rich("ticker", {
              projects: portfolio.projects.length,
              workspaces: portfolio.totalActiveWorkspaces,
              needs: decisions,
              b: (chunks) => (
                <b className="font-semibold text-ink-2">{chunks}</b>
              ),
            })}
          </LiveTicker>

          <OnboardingChecklist
            labels={{
              connected: t("onboardingConnected"),
              flowReady: t("onboardingFlowReady"),
              taskLaunched: t("onboardingTaskLaunched"),
              title: t("onboardingTitle"),
            }}
            progress={portfolio.onboarding}
          />

          {decisions > 0 ? (
            <DecisionsSummary
              count={decisions}
              href="/inbox"
              items={inbox.items.slice(0, 3)}
              labels={{
                title: t("inboxTitle", { count: decisions }),
                seeAll: t("seeAll"),
                company: tInbox("company"),
              }}
            />
          ) : null}

          <section
            aria-label="Projects"
            className="grid grid-cols-[repeat(auto-fit,minmax(300px,1fr))] gap-[18px] [[data-density=compact]_&]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))] [[data-density=compact]_&]:gap-3 [[data-density=list]_&]:grid-cols-1 [[data-density=list]_&]:gap-2"
          >
            {portfolio.projects.map((project) => (
              <ProjectCard
                key={project.id}
                project={project}
                spaces={spaceChipsByProject.get(project.id)}
              />
            ))}
            <NewProjectTile canCreate={user.role === "admin"} />
          </section>
        </>
      )}
    </>
  );
}
