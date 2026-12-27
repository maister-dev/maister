import type { RailBadges } from "@/components/chrome/left-rail-nav";
import type { SessionUser } from "@/lib/authz";
import type { ReactElement, ReactNode } from "react";

import { getTranslations } from "next-intl/server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { getActiveAgentExecutions } from "@/lib/agents/activity-queries";
import { ActiveAgentExecutions } from "@/components/agents/active-agent-executions";
import {
  AttentionChrome,
  AttentionRouteContent,
} from "@/components/attention/attention-chrome";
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
import {
  CONNECT_PATH_HEADER,
  POST_LOGIN_PATH,
  parseConnectComputerReturnPath,
} from "@/lib/auth/safe-redirect";
import { getPublicAuthConfig } from "@/lib/auth/config";
import {
  canChangeLocalPassword,
  getSessionUser,
  isPasswordChangeEnforced,
  requireActiveSession,
} from "@/lib/authz";
import { MaisterError } from "@/lib/errors";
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
} from "@/lib/execution-host/platform-status";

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
  const publicAuth = getPublicAuthConfig();

  if (
    !sessionUser ||
    sessionUser.accountStatus !== "active" ||
    isPasswordChangeEnforced(sessionUser)
  ) {
    const path = parseConnectComputerReturnPath(
      (await headers()).get(CONNECT_PATH_HEADER),
    );

    if (path) redirect(POST_LOGIN_PATH + "?next=" + encodeURIComponent(path));
  }

  if (!sessionUser) {
    const reason = publicAuth.providers.length > 0 ? "session_revoked" : "none";

    redirect(`/api/auth/session-invalidated?reason=${reason}`);
  }

  if (sessionUser.accountStatus !== "active") {
    const reason =
      sessionUser.accountStatus === "disabled" ? "disabled" : "pending";

    redirect(`/api/auth/session-invalidated?reason=${reason}`);
  }

  if (isPasswordChangeEnforced(sessionUser)) {
    redirect("/change-password");
  }

  return (
    <AttentionChrome
      key={sessionUser.id}
      initialShell={await renderAppChrome(sessionUser, renderedAt)}
      refreshAction={refreshAppChrome.bind(
        null,
        sessionUser.id,
        sessionUser.role,
      )}
    >
      {children}
    </AttentionChrome>
  );
}

async function refreshAppChrome(
  ownerId: string,
  role: SessionUser["role"],
): Promise<ReactElement> {
  "use server";

  const renderedAt = readServerClockMs();
  const sessionUser = await requireActiveSession();

  if (sessionUser.id !== ownerId || sessionUser.role !== role)
    throw new MaisterError("UNAUTHORIZED", "The workspace session changed");

  return renderAppChrome(sessionUser, renderedAt);
}

async function renderAppChrome(
  sessionUser: SessionUser,
  renderedAt: number,
): Promise<ReactElement> {
  const [mode, railSpacesNav, enrollableProjects] = await Promise.all([
    getWorkspaceMode(sessionUser.id),
    getRailSpacesNavigation(getDb(), sessionUser),
    listEnrollableProjects(getDb(), sessionUser),
  ]);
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
  ] = await Promise.all([
    getVisibleProjectIds(sessionUser.id, sessionUser.role).then((projectIds) =>
      getActiveAgentExecutions(getDb(), projectIds),
    ),
    getRailWorkspaceGroups(sessionUser.id, sessionUser.role),
    getPlatformStatus(),
    getPlatformDiagnostics(),
    loadRunnerReadinessRows(),
    getDecisionsCount(sessionUser.id, sessionUser.role),
    getUpdatesCount(sessionUser.id, sessionUser.role),
    getProposalReviewCounter(sessionUser.id),
    // ADR-191 D2: a state, computed once here like the counters.
    readLibrarianIndicator(sessionUser.id, getDb() as never).catch(
      () => "none" as const,
    ),
  ]);

  const runnersReadiness = summarizeAdapterReadiness({
    runners: runnerRows,
    diagnostics,
  });

  const navUser = {
    name: sessionUser.name ?? sessionUser.email ?? "you",
    email: sessionUser.email ?? "",
    role: sessionUser.role,
    canChangePassword: canChangeLocalPassword(sessionUser),
    initials: initialsOf(sessionUser.name ?? null, sessionUser.email ?? null),
  };
  const [tNav, tRun] = await Promise.all([
    getTranslations("nav"),
    getTranslations("run"),
  ]);
  const railSections = buildLeftRailSections(
    (key) => tNav(key),
    sessionUser.role,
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
        librarianEntry={<LibrarianTrigger />}
        mode={mode}
        projectNavigation={
          <ProjectRail
            mobile
            archivedDiscussions={railSpacesNav.archivedDiscussions}
            canCreateSpace={railSpacesNav.canCreateSpace}
            enrollableProjects={enrollableProjects}
            projects={railProjects}
            spaces={railSpacesNav.spaces}
            unboundDiscussions={railSpacesNav.unboundDiscussions}
          />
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
              userRole={sessionUser.role}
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
        <main className="min-w-0 px-4 pb-12 pt-7 md:px-9">
          <AttentionRouteContent />
        </main>
        <LibrarianPanel />
      </div>

      <StatusBar
        liveStatus={
          <AttentionLiveRefresh
            labels={{
              disconnected: tRun("streamDisconnected"),
              live: tRun("streamLive"),
              reconnect: tRun("streamReconnect"),
              reconnecting: tRun("streamReconnecting"),
            }}
          />
        }
        platformHref={
          sessionUser.role === "admin" ? "/admin/execution-host" : undefined
        }
        platformStatus={platformStatus}
      />
    </div>
  );

  // ADR-191 D3: one provider around the trigger and the panel, so a route
  // change remounts neither.
  return (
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
  );
}
