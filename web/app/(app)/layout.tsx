import type { RailBadges } from "@/components/chrome/left-rail-nav";
import type { ReactElement, ReactNode } from "react";

import { getTranslations } from "next-intl/server";
import { redirect } from "next/navigation";

import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { getActiveAgentExecutions } from "@/lib/agents/activity-queries";
import { ActiveAgentExecutions } from "@/components/agents/active-agent-executions";
import { AttentionLiveRefresh } from "@/components/attention/attention-live-refresh";
import { AttentionReviewProvider } from "@/components/attention/attention-review-watch";
import { AttentionStreamProvider } from "@/components/attention/attention-stream-provider";
import { LibrarianPanel } from "@/components/librarian/librarian-panel";
import { LibrarianProvider } from "@/components/librarian/librarian-provider";
import { LibrarianTrigger } from "@/components/librarian/librarian-trigger";
import { LeftRail } from "@/components/chrome/left-rail";
import { NavCrumb } from "@/components/chrome/nav-crumb";
import { buildLeftRailSections } from "@/components/chrome/left-rail-sections";
import { StatusBar } from "@/components/chrome/status-bar";
import { TopNav } from "@/components/chrome/top-nav";
import { ProductDesktopRail } from "@/components/product-workspace/product-desktop-rail";
import { ProjectRail } from "@/components/product-workspace/project-rail";
import { WorkspaceRail } from "@/components/product-workspace/workspace-rail";
import { summarizeAdapterReadiness } from "@/lib/acp-runners/readiness-summary";
import { loadRunnerReadinessRows } from "@/lib/acp-runners/runner-readiness-rows";
import { isLocalLoginEnabled } from "@/lib/auth/config";
import { getSessionUser } from "@/lib/authz";
import { getUserAuthSummary } from "@/lib/users";
import { readServerClockMs } from "@/lib/server-clock";
import { getDb } from "@/lib/db/client";
import { readLibrarianIndicator } from "@/lib/librarian/view";
import { getWorkspaceMode } from "@/lib/product-workspace/preferences";
import { getDecisionsCount } from "@/lib/queries/decisions";
import { getUpdatesCount } from "@/lib/queries/updates";
import { getProposalReviewCounter } from "@/lib/queries/knowledge-memory-reviews";
import { getRailWorkspaceGroups } from "@/lib/queries/portfolio";
import {
  getRailSpacesNavigation,
  listEnrollableProjects,
} from "@/lib/spaces/overview";
import {
  getPlatformDiagnostics,
  getPlatformStatus,
} from "@/lib/execution-host";

function initialsOf(name: string | null, email: string | null): string {
  const source = (name ?? email ?? "?").trim();
  const parts = source.split(/[\s@.]+/).filter(Boolean);

  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();

  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export default async function AppLayout({
  children,
}: {
  children: ReactNode;
}): Promise<ReactElement> {
  // ADR-171 D7: the render's cursor, taken before any read. Everything this
  // render shows was read at or after it, so the attention stream's scan from
  // here misses nothing the page could be stale about.
  const renderedAt = readServerClockMs();
  const sessionUser = await getSessionUser();

  if (!sessionUser) {
    redirect("/api/auth/session-invalidated?reason=session_revoked");
  }

  if (sessionUser.accountStatus !== "active") {
    const reason =
      sessionUser.accountStatus === "disabled" ? "disabled" : "pending";

    redirect(`/api/auth/session-invalidated?reason=${reason}`);
  }

  // Force a password change before any app access (seeded admin / admin-reset).
  if (sessionUser?.mustChangePassword) {
    redirect("/change-password");
  }
  const mode = sessionUser ? await getWorkspaceMode(sessionUser.id) : undefined;
  const [railSpacesNav, enrollableProjects] = sessionUser
    ? await Promise.all([
        getRailSpacesNavigation(getDb(), sessionUser),
        listEnrollableProjects(getDb(), sessionUser),
      ])
    : [
        {
          spaces: [],
          standaloneProjects: [],
          unboundDiscussions: [],
          archivedDiscussions: [],
          canCreateSpace: false,
        },
        [],
      ];
  const railProjects = [...railSpacesNav.standaloneProjects].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  // ATN-05 / ADR-169 D7: BOTH counters are computed here, once, and passed
  // down. No surface recomputes its own number, and no badge derives one from
  // the other — they are separate populations.
  const [
    activeExecutions,
    railWorkspaceGroups,
    platformStatus,
    diagnostics,
    runnerRows,
    decisions,
    updates,
    reviewCounter,
    librarianIndicator,
    authSummary,
  ] = await Promise.all([
    sessionUser
      ? getVisibleProjectIds(sessionUser.id, sessionUser.role).then(
          (projectIds) => getActiveAgentExecutions(getDb(), projectIds),
        )
      : [],
    sessionUser ? getRailWorkspaceGroups(sessionUser.id, sessionUser.role) : [],
    getPlatformStatus(),
    getPlatformDiagnostics(),
    loadRunnerReadinessRows(),
    sessionUser ? getDecisionsCount(sessionUser.id, sessionUser.role) : 0,
    sessionUser ? getUpdatesCount(sessionUser.id, sessionUser.role) : 0,
    sessionUser
      ? getProposalReviewCounter(sessionUser.id)
      : { reviews: 0, reviewVersion: undefined },
    // ADR-191 D2: a state, computed once here like the counters.
    sessionUser
      ? readLibrarianIndicator(sessionUser.id, getDb() as never).catch(
          () => "none" as const,
        )
      : ("none" as const),
    getUserAuthSummary(sessionUser.id),
  ]);

  const runnersReadiness = summarizeAdapterReadiness({
    runners: runnerRows,
    diagnostics,
  });

  const navUser = sessionUser
    ? {
        name: sessionUser.name ?? sessionUser.email ?? "you",
        email: sessionUser.email ?? "",
        role: sessionUser.role,
        canChangePassword:
          authSummary.hasLocalPassword && isLocalLoginEnabled(),
        initials: initialsOf(
          sessionUser.name ?? null,
          sessionUser.email ?? null,
        ),
      }
    : undefined;
  const [tNav, tRun] = await Promise.all([
    getTranslations("nav"),
    getTranslations("run"),
  ]);
  const railSections = buildLeftRailSections(
    (key) => tNav(key),
    sessionUser?.role,
  );
  const railBadges: RailBadges = {
    inbox: {
      value: decisions,
      tone: "attention",
      label: tNav("badgeDecisions").replace("$count", String(decisions)),
    },
    activity: {
      value: updates,
      tone: "neutral",
      label: tNav("badgeUpdates").replace("$count", String(updates)),
    },
    reviews: {
      value: reviewCounter.reviews,
      tone: "neutral",
      label: tNav("badgeReviews", { count: reviewCounter.reviews }),
    },
  };

  const attentionSince = {
    cursor: String(renderedAt),
    decisions,
    updates,
    ...reviewCounter,
  };

  const shell = (
    <div className="flex min-h-screen flex-col bg-paper-warm pb-9">
      <TopNav
        agentExecutions={<ActiveAgentExecutions items={activeExecutions} />}
        badges={railBadges}
        crumb={
          <NavCrumb
            fallback={tNav("crumbDesk")}
            labels={Object.fromEntries(
              railSections.map((section) => [section.id, section.label]),
            )}
          />
        }
        librarianEntry={sessionUser ? <LibrarianTrigger /> : undefined}
        mode={mode}
        projectNavigation={
          sessionUser ? (
            <ProjectRail
              mobile
              archivedDiscussions={railSpacesNav.archivedDiscussions}
              canCreateSpace={railSpacesNav.canCreateSpace}
              enrollableProjects={enrollableProjects}
              projects={railProjects}
              spaces={railSpacesNav.spaces}
              unboundDiscussions={railSpacesNav.unboundDiscussions}
            />
          ) : undefined
        }
        sections={railSections}
        user={navUser}
      />

      <div
        data-shell
        className="grid flex-1 grid-cols-1 md:grid-cols-[auto_1fr] xl:grid-cols-[auto_1fr_auto]"
        data-density="comfy"
      >
        <WorkspaceRail
          engineering={
            <LeftRail
              agentExecutionCount={activeExecutions.length}
              agentExecutions={
                <ActiveAgentExecutions items={activeExecutions} />
              }
              badges={railBadges}
              platformStatus={platformStatus}
              runnersReadiness={runnersReadiness}
              sections={railSections}
              userRole={sessionUser?.role}
              workspaceGroups={railWorkspaceGroups}
            />
          }
          preference={mode}
          product={
            <ProductDesktopRail
              archivedDiscussions={railSpacesNav.archivedDiscussions}
              badges={railBadges}
              canCreateSpace={railSpacesNav.canCreateSpace}
              enrollableProjects={enrollableProjects}
              projects={railProjects}
              sections={railSections}
              spaces={railSpacesNav.spaces}
              unboundDiscussions={railSpacesNav.unboundDiscussions}
            />
          }
        />
        <main className="min-w-0 px-4 pb-12 pt-7 md:px-9">{children}</main>
        {sessionUser ? <LibrarianPanel /> : null}
      </div>

      <StatusBar
        liveStatus={
          sessionUser ? (
            <AttentionLiveRefresh
              labels={{
                disconnected: tRun("streamDisconnected"),
                live: tRun("streamLive"),
                reconnect: tRun("streamReconnect"),
                reconnecting: tRun("streamReconnecting"),
              }}
            />
          ) : null
        }
        platformHref={
          sessionUser?.role === "admin" ? "/admin/execution-host" : undefined
        }
        platformStatus={platformStatus}
      />
    </div>
  );

  // ADR-191 D3: one provider around the trigger and the panel, so a route
  // change remounts neither.
  return sessionUser ? (
    <LibrarianProvider
      initialIndicator={librarianIndicator}
      ownerId={sessionUser.id}
    >
      <AttentionReviewProvider>
        <AttentionStreamProvider since={attentionSince}>
          {shell}
        </AttentionStreamProvider>
      </AttentionReviewProvider>
    </LibrarianProvider>
  ) : (
    shell
  );
}
