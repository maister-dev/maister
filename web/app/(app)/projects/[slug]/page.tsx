import type { ProjectTab } from "@/components/board/project-tabs";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";
import pino from "pino";

import { IncomingRequests } from "@/components/agents/incoming-requests";
import { incomingStates, maxIncomingPages } from "@/lib/queries/incoming";
import { parsePageParam } from "@/lib/numbered-page";
import { ProjectWorkspaces } from "@/components/projects/project-workspaces";
import { ProjectAgentsPanel as AgentsAttachPanelLoader } from "@/components/agents/project-agents-panel";
import { AttentionPageScope } from "@/components/attention/attention-page-scope";
import { NativeProjectBoard } from "@/components/board/native-project-board";
import { ProjectBrainPanel } from "@/components/brain/project-brain-panel";
import { HitlInboxGrid } from "@/components/inbox/hitl-inbox-list";
import { NewTaskModal } from "@/components/board/new-task-modal";
import { ProjectTabs } from "@/components/board/project-tabs";
import { ActivityPanel } from "@/components/board/panels/activity-panel";
import { ProjectPackageContents } from "@/components/board/panels/project-package-contents";
import { ProjectLocalPackages } from "@/components/board/panels/project-local-packages";
import { ProjectPackagesSection } from "@/components/board/panels/project-packages-section";
import { IntegrationsPanel } from "@/components/board/panels/integrations-panel";
import { McpPanel } from "@/components/board/panels/mcp-panel";
import { RepoFilesPanel } from "@/components/board/panels/repo-files-panel";
import { SettingsPanel } from "@/components/board/panels/settings-panel";
import { WebhooksPanel } from "@/components/board/panels/webhooks-panel";
import { ProjectMembersPanel } from "@/components/project/project-members-panel";
import { ConfigPersistBanner } from "@/components/projects/config-persist-banner";
import { SchedulesPanel } from "@/components/schedules/schedules-panel";
import { SpaceOriginBar } from "@/components/spaces/space-origin-bar";
import { AutomationsPanel } from "@/components/automations/automations-panel";
import { PageHeader } from "@/components/ui/page-header";
import {
  getProjectRoleCached,
  getSessionUser,
  isPasswordChangeEnforced,
  requireProjectAction,
} from "@/lib/authz";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { RunSourceUnavailable } from "@/components/runs/run-source-unavailable";
import { isBrainSchemaApplied } from "@/lib/brain/guard";
import { canShowProjectBrainTab } from "@/lib/brain/availability";
import {
  loadBrainHealthStatus,
  loadProjectBrainPanelData,
  type BrainUiDb,
} from "@/lib/brain/ui-queries";
import { readServerClockMs } from "@/lib/server-clock";
import { getDb } from "@/lib/db/client";
import { getActivityFeed } from "@/lib/queries/activity";
import {
  getBoardTaskCount,
  readBoardWithTaskRelations,
} from "@/lib/queries/board";
import { filterVisibleProjectsByIds } from "@/lib/queries/visible-projects";
import { getProjectPackageContents } from "@/lib/queries/project-package-contents";
import {
  getAvailablePackageInstalls,
  getProjectDependencyDeclarations,
  getProjectPackageAttachments,
} from "@/lib/queries/packages";
import { getProjectLocalPackages } from "@/lib/queries/project-local-packages";
import { getDecisionsCount } from "@/lib/queries/decisions";
import { getHitlInbox } from "@/lib/queries/hitl";
import { listProposalReviews } from "@/lib/queries/knowledge-memory-reviews";
import {
  ACTIVITY_LOG_ACTOR_TYPES,
  ACTIVITY_LOG_EVENT_KINDS,
  ACTIVITY_LOG_PAGE_SIZE,
  getProjectActivityLog,
  parseActivityLogFilters,
} from "@/lib/queries/activity";
import { TaskActivityLog } from "@/components/board/panels/task-activity-log";
import { reposRoot } from "@/lib/instance-config";
import { formatProjectRepoPath } from "@/lib/project-path-display";
import {
  getProjectBySlugCached,
  getProjectPageData,
} from "@/lib/queries/project";
import { getProjectMcpHub } from "@/lib/mcp/hub-service";
import {
  listBindings,
  listPlatformBindCandidates,
} from "@/lib/mcp/binding-service";
import { listProjectMcps } from "@/lib/mcp/project-mcp-service";
import { listProjectMembers } from "@/lib/project-members";
import { listProjectSchedules } from "@/lib/run-schedules/queries";
import { automationListKindSchema } from "@/lib/scheduled-launches/automation-list-selection";
import { listProjectAutomations } from "@/lib/scheduled-launches/queries";
import { listTaskDTOs } from "@/lib/services/tasks";
import { getPlatformStatus } from "@/lib/execution-host";
import { listTokenAudit, TOKEN_AUDIT_PAGE_SIZE } from "@/lib/tokens/audit-list";
import { listTokens } from "@/lib/tokens/list";
import { getProjectSpaceOriginContext } from "@/lib/spaces/overview";
import { listVisibleProjectBranches } from "@/lib/scratch-runs/project-git-visibility";

const brainTabLog = pino({
  name: "app:project-brain",
  level: process.env.LOG_LEVEL ?? "info",
});

const VALID_TABS: readonly ProjectTab[] = [
  "board",
  "incoming",
  "activity",
  "brain",
  "repo",
  "packages",
  "integrations",
  "mcps",
  "automations",
  "agents",
  "members",
  "webhooks",
  "settings",
];

function parseTab(raw: string | string[] | undefined): ProjectTab {
  const value = Array.isArray(raw) ? raw[0] : raw;

  if (value === "schedules") return "automations";

  return (VALID_TABS as readonly string[]).includes(value ?? "")
    ? (value as ProjectTab)
    : "board";
}

interface PageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{
    tab?: string | string[];
    kind?: string | string[];
    registered?: string;
    file?: string | string[];
    ref?: string | string[];
    actor_type?: string | string[];
    event_kind?: string | string[];
    task?: string | string[];
    page?: string | string[];
    incoming_state?: string;
    audit_token?: string | string[];
    audit_result?: string | string[];
    audit_page?: string | string[];
    brain_query?: string | string[];
    sourceQuery?: string | string[];
    sourcePage?: string | string[];
    brainItem?: string | string[];
    workspaces?: string | string[];
    workspaceGroup?: string | string[];
    workspaceGroups?: string | string[];
    workspaceAttempts?: string | string[];
  }>;
}

function parseFile(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;

  return value && value.length > 0 ? value : null;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const tPortfolio = await getTranslations("portfolio");
  const fallback = { title: tPortfolio("heading") };
  const user = await getSessionUser();

  if (
    !user ||
    user.accountStatus !== "active" ||
    isPasswordChangeEnforced(user)
  ) {
    return fallback;
  }

  const { slug } = await params;
  const project = await getProjectBySlugCached(slug);

  if (!project || project.archivedAt) {
    return fallback;
  }

  const role =
    user.role === "admin"
      ? "owner"
      : await getProjectRoleCached(user.id, project.id);

  if (role === null) {
    return fallback;
  }

  return { title: project.name };
}

async function loadBoardPanel(projectId: string, userId: string) {
  const [{ board, relatedProjectIds }, hitl, platformStatus] =
    await Promise.all([
      readBoardWithTaskRelations(projectId),
      getHitlInbox(projectId, { recipient: { kind: "user", userId } }),
      getPlatformStatus(),
    ]);

  return {
    boardCount: board.totalTasks,
    panel: { board, hitl, platformStatus, relatedProjectIds },
  };
}

export default async function ProjectBoardPage({
  params,
  searchParams,
}: PageProps): Promise<ReactElement> {
  const { slug } = await params;
  const search = await searchParams;
  const {
    tab: rawTab,
    file: rawFile,
    ref: rawRef,
    page: rawPage,
    incoming_state: rawIncomingState,
    audit_token: rawAuditToken,
    audit_result: rawAuditResult,
    audit_page: rawAuditPage,
    brain_query: rawBrainQuery,
  } = search;
  const requestedTab = parseTab(rawTab);
  const one = (v: string | string[] | undefined): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
  const auditResult = one(rawAuditResult);
  const auditFilters = {
    tokenId: one(rawAuditToken),
    result: (auditResult === "ok" || auditResult === "error"
      ? auditResult
      : undefined) as "ok" | "error" | undefined,
    page: parsePageParam(rawAuditPage),
  };
  const brainQuery = one(rawBrainQuery) ?? "";
  const sourceQuery = (one(search.sourceQuery) ?? "").trim().slice(0, 256);
  const selectedMemoryId = one(search.brainItem)?.slice(0, 192);
  const sourcePage = Math.min(
    5000,
    Math.max(1, Number.parseInt(one(search.sourcePage) ?? "1", 10) || 1),
  );
  const file = parseFile(rawFile);

  const user = await getSessionUser();

  if (!user) notFound();
  if (user.accountStatus !== "active") redirect("/login");
  if (isPasswordChangeEnforced(user)) redirect("/change-password");

  const project = await getProjectBySlugCached(slug);

  if (!project || project.archivedAt) notFound();

  const role =
    user.role === "admin"
      ? "owner"
      : await getProjectRoleCached(user.id, project.id);

  if (role === null) notFound();

  const brainSchemaApplied = await isBrainSchemaApplied(
    getDb() as unknown as BrainUiDb,
  );
  const showBrainTab = canShowProjectBrainTab({ brainSchemaApplied });
  const tab =
    requestedTab === "brain" && !showBrainTab ? "board" : requestedTab;

  const canAct = role === "owner" || role === "admin" || role === "member";
  const isAdmin = role === "owner" || role === "admin";
  // ADR-129 (W-D): the project MCP hub — feeds the header metacell count and the
  // board tab's requirements ledger.
  const mcpHub = await getProjectMcpHub(project.id);
  // Package trust fans out to every attached project — global admin only.
  const canTrustPackages = user.role === "admin";
  const canReadRepoFiles =
    role === "owner" || role === "admin" || role === "member";

  const t = await getTranslations("board");
  const tProject = await getTranslations("projects");
  const tDependencies = await getTranslations("dependencies");
  const registrationStatus = search.registered;
  const showRegistration =
    isAdmin &&
    ["remote", "no-remote", "initialized"].includes(registrationStatus ?? "");
  const declarations =
    isAdmin && (tab === "packages" || tab === "settings")
      ? await getProjectDependencyDeclarations(project.id)
      : [];
  const tNewTask = await getTranslations("newtask");
  const tCommon = await getTranslations("common");
  const tScratch = await getTranslations("scratch");
  const tWorkbench = await getTranslations("workbench");
  const tLog = await getTranslations("projectLog");
  const tBrain = await getTranslations("brain");
  const tAutomations = await getTranslations("automations");
  const displayRepoPath = formatProjectRepoPath(project.repoPath, reposRoot());

  const filesLabels = {
    title: tWorkbench("files.title"),
    empty: tWorkbench("files.empty"),
    tooLarge: tWorkbench("files.tooLarge"),
    binary: tWorkbench("files.binary"),
    notFound: tWorkbench("files.notFound"),
    loadError: tWorkbench("files.loadError"),
    forbidden: tWorkbench("files.forbidden"),
    treeLabel: tWorkbench("files.treeLabel"),
    selectPrompt: tWorkbench("files.selectPrompt"),
    branchLabel: tWorkbench("files.branchLabel"),
    fetchOrigin: tWorkbench("files.fetchOrigin"),
    fetching: tWorkbench("files.fetching"),
    fetchFailed: tWorkbench("files.fetchFailed"),
  };

  const [pageData, { boardCount, panel }, projectDecisions, spaceOrigin] =
    await Promise.all([
      getProjectPageData(project, user.id),
      tab === "board"
        ? loadBoardPanel(project.id, user.id)
        : getBoardTaskCount(project.id).then((boardCount) => ({
            boardCount,
            panel: null,
          })),
      // ADR-169 D8: the project-scoped slice of the SAME canonical queue, not a
      // second local sum that is free to disagree with the rail badge.
      getDecisionsCount(user.id, user.role, { projectId: project.id }),
      getProjectSpaceOriginContext(getDb(), user, project.id, undefined),
    ]);
  const boardScope =
    panel &&
    (rawTab === undefined || rawTab === "board") &&
    spaceOrigin.visibleSpaces.length === 0
      ? await filterVisibleProjectsByIds(
          user.id,
          user.role,
          panel.relatedProjectIds,
        )
      : null;
  const logFilters = parseActivityLogFilters(search, project.taskKey);
  const activityLog =
    tab === "activity"
      ? await getProjectActivityLog(project.id, logFilters)
      : null;
  const integrationsTokens =
    tab === "integrations" && isAdmin ? await listTokens(project.id) : [];
  const tokenAudit =
    tab === "integrations" && isAdmin
      ? await listTokenAudit(project.id, auditFilters)
      : null;
  // ADR-129 (W-D, T6.2): the board MCP tab's write surfaces (bindings, connect
  // candidates, project-local rows). Loaded only for an admin on the mcps tab;
  // the requirements ledger + effective count come from the always-loaded hub.
  const mcpPanelData =
    tab === "mcps" && isAdmin
      ? {
          bindings: await listBindings(project.id),
          platformCandidates: await listPlatformBindCandidates(),
          projectServers: await listProjectMcps(project.id),
        }
      : { bindings: [], platformCandidates: [], projectServers: [] };
  // Branch picker for the repo tab; a broken repo_path falls back to the
  // default branch rather than crashing the page. currentRef is constrained to
  // a real branch (or the default), and always present in branchOptions so the
  // <select> has a matching value.
  const repoBranches =
    tab === "repo"
      ? await listVisibleProjectBranches({
          db: getDb(),
          projectId: project.id,
          repoPath: project.repoPath,
          viewerUserId: user.id,
        }).catch(() => [project.mainBranch])
      : [];
  const requestedRef = one(rawRef);
  const currentRef =
    requestedRef && repoBranches.includes(requestedRef)
      ? requestedRef
      : project.mainBranch;
  const branchOptions = repoBranches.includes(currentRef)
    ? repoBranches
    : [currentRef, ...repoBranches];
  const brainPanelData =
    tab === "brain"
      ? await (async () => {
          const startedAt = readServerClockMs();
          const db = getDb() as unknown as BrainUiDb;

          if (!brainSchemaApplied) {
            return {
              indexStatus: {
                activeJobs: [],
                completed: 0,
                failed: 0,
                failedSourceCount: 0,
                enabledSourceCount: 0,
                indexedChunkCount: 0,
                indexedFileCount: 0,
                latestSourceIndexedAt: null,
                queued: 0,
                running: 0,
                sourceCount: 0,
              },
              memory: [],
              sources: [],
              hasMoreSources: false,
              pendingReviews: 0,
              selectedMemory: null,
              healthStatus: {
                retrievalMode: "lexical-only" as const,
                indexedCount: 0,
                chunkCount: 0,
                lastIndexedAt: null,
                embeddingModel: null,
                embeddingDimensions: null,
              },
            };
          }

          await requireProjectAction(project.id, "readBrain");

          const [data, reviews, healthStatus] = await Promise.all([
            loadProjectBrainPanelData(
              db,
              { projectId: project.id, userId: user.id },
              brainQuery,
              sourceQuery,
              sourcePage,
              selectedMemoryId,
            ),
            listProposalReviews(getDb(), user.id, {
              kind: "brain",
              projectId: project.id,
              limit: 1,
            }),
            loadBrainHealthStatus(db, {
              projectId: project.id,
              userId: user.id,
            }),
          ]);

          brainTabLog.debug(
            {
              ownerFilter: project.id,
              retrievalMode: data.retrievalMode ?? healthStatus.retrievalMode,
              resultCount: data.memory.length,
              durationMs: readServerClockMs() - startedAt,
            },
            "[ProjectBrainTab.load] loaded project brain tab",
          );

          return {
            ...data,
            pendingReviews: reviews.total,
            healthStatus: {
              ...healthStatus,
              retrievalMode: data.retrievalMode ?? healthStatus.retrievalMode,
            },
          };
        })()
      : {
          indexStatus: {
            activeJobs: [],
            completed: 0,
            failed: 0,
            failedSourceCount: 0,
            enabledSourceCount: 0,
            indexedChunkCount: 0,
            indexedFileCount: 0,
            latestSourceIndexedAt: null,
            queued: 0,
            running: 0,
            sourceCount: 0,
          },
          memory: [],
          sources: [],
          hasMoreSources: false,
          pendingReviews: 0,
          selectedMemory: null,
          healthStatus: undefined,
        };
  const automationKind = automationListKindSchema.safeParse(search.kind).data;
  const automationsPage =
    tab === "automations"
      ? await listProjectAutomations({
          recipient: { kind: "user", userId: user.id },
          projectId: project.id,
          projectSlug: slug,
          kind: automationKind,
          limit: 50,
        }).catch((error: unknown) => {
          if (isRunKnowledgeUnavailable(error)) return null;
          throw error;
        })
      : null;

  return (
    <>
      {panel &&
      boardScope &&
      boardScope.length === panel.relatedProjectIds.length ? (
        <AttentionPageScope
          pathname={`/projects/${encodeURIComponent(project.slug)}`}
          projectIds={[project.id, ...boardScope.map(({ id }) => id)]}
          surface="board"
        />
      ) : null}
      {showRegistration ? (
        <aside className="mb-4 rounded-lg border border-line bg-paper p-3">
          <p className="font-semibold">{tProject("successTitle")}</p>
          {registrationStatus !== "remote" && !project.repoUrl ? (
            <p>
              {tProject(
                registrationStatus === "initialized"
                  ? "warnInitialized"
                  : "warnNotGit",
              )}
            </p>
          ) : null}
          <div className="flex gap-4">
            <Link className="underline" href={`/projects/${slug}?tab=packages`}>
              {tDependencies("heading")}
            </Link>
            <Link className="underline" href="/projects/new">
              {tProject("registerAnother")}
            </Link>
          </div>
        </aside>
      ) : null}
      <PageHeader
        actions={
          canAct ? (
            <div className="flex gap-2">
              <Link
                className="inline-flex items-center rounded-md border border-line bg-paper px-3 py-2 font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-ink transition-colors hover:bg-ivory"
                href={`/scratch-runs/new?projectId=${project.id}`}
              >
                {tScratch("launch")}
              </Link>
              <NewTaskModal
                flows={pageData.flows}
                labels={{
                  trigger: t("newTask"),
                  title: tNewTask("title"),
                  titleLabel: tNewTask("titleLabel"),
                  titlePlaceholder: tNewTask("titlePlaceholder"),
                  promptLabel: tNewTask("promptLabel"),
                  promptPlaceholder: tNewTask("promptPlaceholder"),
                  flowLabel: tNewTask("flowLabel"),
                  flowNone: tNewTask("flowNone"),
                  noEnabledFlow: tNewTask("noEnabledFlow"),
                  managePackages: tNewTask("managePackages"),
                  create: tNewTask("create"),
                  cancel: tCommon("cancel"),
                }}
                packagesHref={`/projects/${slug}?tab=packages`}
                slug={slug}
              />
            </div>
          ) : undefined
        }
        below={
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Count
                label={t("workspaces.executing")}
                tone="flight"
                value={pageData.executingCount}
              />
              <Count
                label={t("workspaces.decisions")}
                tone="needs"
                value={projectDecisions}
              />
              <Count
                label={t("workspaces.retained")}
                value={pageData.activeWorkspaces.length}
              />
              <SpaceOriginBar
                mode="engineering"
                visibleSpaces={spaceOrigin.visibleSpaces}
              />
            </div>
            <details className="mt-2 text-xs">
              <summary className="cursor-pointer text-mute">
                {t("workspaces.projectDetails")}
              </summary>
              <dl className="mt-1 grid gap-1 text-mute">
                {canReadRepoFiles ? (
                  <div>
                    <dt className="sr-only">{t("workspaces.repository")}</dt>
                    <dd className="break-all">{displayRepoPath}</dd>
                  </div>
                ) : null}
                <div>
                  <dt className="inline">{t("defaultAgent")} · </dt>
                  <dd className="inline">
                    {pageData.defaultRunnerLabel ??
                      pageData.defaultAgent ??
                      "—"}
                  </dd>
                </div>
                <div>
                  <dt className="inline">{t("flowsConfigured")} · </dt>
                  <dd className="inline">
                    {pageData.flows.map((flow) => flow.ref).join(" · ") || "—"}
                  </dd>
                </div>
                <div>
                  <dt className="inline">{t("mcps")} · </dt>
                  <dd className="inline">{mcpHub.effectiveCount}</dd>
                </div>
                <div>
                  <dt className="inline">{t("team")} · </dt>
                  <dd className="inline">{pageData.members.length}</dd>
                </div>
              </dl>
            </details>
          </>
        }
        className="mb-3 border-b border-line pb-3"
        size="compact"
        testId="project-board-header"
        title={project.name}
      />

      <div className="mb-3">
        {tab !== "settings" && isAdmin ? (
          <div className="mb-2">
            <ConfigPersistBanner
              key={slug}
              actorUserId={user.id}
              exportRevision={project.configExportRevision.toString()}
              slug={slug}
            />
          </div>
        ) : null}
        <ProjectWorkspaces
          active={pageData.activeExecutions}
          attemptLimit={workspacePageLimit(one(search.workspaceAttempts))}
          canAct={canAct}
          groupLimit={workspacePageLimit(one(search.workspaceGroups))}
          open={one(search.workspaces) === "open"}
          retained={pageData.activeWorkspaces}
          search={search}
          selectedGroup={one(search.workspaceGroup)}
          slug={slug}
        />
      </div>

      <ProjectTabs
        active={tab}
        boardCount={boardCount}
        showBrain={showBrainTab}
        slug={slug}
      />

      {tab === "incoming" ? (
        <IncomingRequests
          page={Math.min(maxIncomingPages, parsePageParam(rawPage))}
          projectId={project.id}
          slug={slug}
          state={incomingStates.find((state) => state === rawIncomingState)}
          taskKey={project.taskKey}
        />
      ) : null}
      {panel ? (
        <section>
          {panel.hitl.count > 0 ? (
            <section aria-label="Human-in-the-loop inbox" className="mb-7">
              <h2 className="mb-3.5 inline-flex items-center gap-2.5 font-sans text-sm font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-amber before:content-['']">
                {t("hitlInbox")}
                <span className="rounded-full border border-amber-line bg-paper px-2.5 py-[3px] font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-amber">
                  {t("paused", { count: panel.hitl.count })}
                </span>
              </h2>
              <HitlInboxGrid
                canAct={canAct}
                canReadRepoFiles={canReadRepoFiles}
                currentUserId={user.id}
                items={panel.hitl.items}
              />
            </section>
          ) : null}
          <NativeProjectBoard
            canAct={canAct}
            data={panel.board}
            platformStatus={panel.platformStatus}
            slug={slug}
          />
        </section>
      ) : null}

      {tab === "activity" ? (
        <>
          <ActivityPanel
            events={await getActivityFeed(project.id, {
              recipient: { kind: "user", userId: user.id },
            })}
          />
          {activityLog ? (
            <TaskActivityLog
              filters={logFilters}
              labels={{
                title: tLog("title"),
                empty: tLog("empty"),
                invalidTask: tLog("invalidTask"),
                colWhen: tLog("colWhen"),
                colTask: tLog("colTask"),
                colEvent: tLog("colEvent"),
                colActor: tLog("colActor"),
                colDetails: tLog("colDetails"),
                filterActor: tLog("filterActor"),
                filterEvent: tLog("filterEvent"),
                filterTask: tLog("filterTask"),
                filterAny: tLog("filterAny"),
                pagePrev: tLog("pagePrev"),
                pageNext: tLog("pageNext"),
                // RAW: `NumberedPagination` interpolates `{page}` itself.
                pageLabel: tLog.raw("pageLabel"),
                paginationLabel: tLog("paginationLabel"),
                formerUser: tLog("formerUser"),
                system: tLog("system"),
                actorType: Object.fromEntries(
                  ACTIVITY_LOG_ACTOR_TYPES.map((actor) => [
                    actor,
                    tLog(`actor.${actor}`),
                  ]),
                ),
                eventKind: Object.fromEntries(
                  ACTIVITY_LOG_EVENT_KINDS.map((kind) => [
                    kind,
                    tLog(`kind.${kind}`),
                  ]),
                ),
              }}
              page={activityLog.page}
              pageSize={ACTIVITY_LOG_PAGE_SIZE}
              rows={activityLog.rows}
              slug={slug}
              total={activityLog.total}
            />
          ) : null}
        </>
      ) : null}

      {tab === "brain" ? (
        <>
          <Link
            className="mb-4 inline-block text-sm text-ink underline"
            href={`/knowledge?owner=${encodeURIComponent(`p:${project.id}`)}`}
          >
            {tBrain("structuredKnowledge")}
          </Link>
          <ProjectBrainPanel
            brainEnabled={project.brainEnabled}
            canManageSources={isAdmin}
            canConfigureEmbeddings={user.role === "admin"}
            hasMoreSources={brainPanelData.hasMoreSources}
            healthStatus={brainPanelData.healthStatus}
            indexStatus={brainPanelData.indexStatus}
            labels={{
              title: tBrain("title"),
              memoryTitle: tBrain("memoryTitle"),
              recentMemoryTitle: tBrain("recentRecordsTitle"),
              enableBrainTitle: tBrain("enableBrainTitle"),
              enableBrainBody: tBrain("enableBrainBody"),
              enableBrainAction: tBrain("enableBrain"),
              searchPlaceholder: tBrain("searchPlaceholder"),
              searchAction: tBrain("searchAction"),
              emptyMemory: tBrain("emptyMemory"),
              memorySearchRequired: tBrain("memorySearchRequired"),
              tierOwned: tBrain("tierOwned"),
              tierIndexed: tBrain("tierIndexed"),
              confidence: tBrain("confidence"),
              indexStatusTitle: tBrain("indexStatusTitle"),
              indexLatestSourceIndex: tBrain("indexLatestSourceIndex"),
              indexIndexedFiles: tBrain("indexIndexedFiles"),
              indexIndexedChunks: tBrain("indexIndexedChunks"),
              indexSources: tBrain("indexSources"),
              indexSourcesHint: tBrain("indexSourcesHint"),
              indexFailedSources: tBrain("indexFailedSources"),
              indexQueue: tBrain("indexQueue"),
              indexQueueHint: tBrain("indexQueueHint"),
              indexLastCompleted: tBrain("indexLastCompleted"),
              indexQueued: tBrain("indexQueued"),
              indexRunning: tBrain("indexRunning"),
              indexFailed: tBrain("indexFailed"),
              indexCompleted: tBrain("indexCompleted"),
              indexConfigureProfile: tBrain("indexConfigureProfile"),
              indexActiveJobs: tBrain("indexActiveJobs"),
              indexNoActiveJobs: tBrain("indexNoActiveJobs"),
              indexOwnedGeneration: tBrain("indexOwnedGeneration"),
              indexProgress: tBrain("indexProgress"),
              indexJobStatus: {
                queued: tBrain("indexJobStatus.queued"),
                running: tBrain("indexJobStatus.running"),
                completed: tBrain("indexJobStatus.completed"),
                failed: tBrain("indexJobStatus.failed"),
              },
              indexJobReason: {
                model_switch: tBrain("indexJobReason.model_switch"),
                manual: tBrain("indexJobReason.manual"),
                event: tBrain("indexJobReason.event"),
                chunker_upgrade: tBrain("indexJobReason.chunker_upgrade"),
              },
              sourcesTitle: tBrain("sourcesTitle"),
              sourcePath: tBrain("sourcePath"),
              sourceKind: tBrain("sourceKind"),
              sourceChunker: tBrain("sourceChunker"),
              sourceStatus: tBrain("sourceStatus"),
              sourceLastIndexed: tBrain("sourceLastIndexed"),
              sourceError: tBrain("sourceError"),
              sourceIndexedFiles: tBrain("sourceIndexedFiles"),
              sourceChunks: tBrain("sourceChunks"),
              sourceEnabled: tBrain("sourceEnabled"),
              sourceDisabled: tBrain("sourceDisabled"),
              sourceNeverIndexed: tBrain("sourceNeverIndexed"),
              reindex: tBrain("reindex"),
              reindexAll: tBrain("reindexAll"),
              proposalsTitle: tBrain("proposalsTitle"),
              pendingBadge: tBrain("pendingBadge"),
              proposalEvidence: tBrain("proposalEvidence"),
              proposalDraft: tBrain("proposalDraft"),
              accept: tBrain("accept"),
              reject: tBrain("reject"),
              rejectReason: tBrain("rejectReason"),
              reviewInInbox: tBrain("openProjectReviews"),
              emptyProposals: tBrain("emptyProposals"),
              reviewHistory: tBrain("reviewHistory"),
              nextSources: tBrain("nextSources"),
              previousSources: tBrain("previousSources"),
              filterSources: tBrain("filterSources"),
              memoryUnavailable: tBrain("memoryUnavailable"),
            }}
            memory={brainPanelData.memory}
            pendingReviews={brainPanelData.pendingReviews}
            projectId={project.id}
            query={brainQuery}
            selectedMemory={brainPanelData.selectedMemory}
            selectedMemoryId={selectedMemoryId}
            slug={slug}
            sourcePage={sourcePage}
            sourceQuery={sourceQuery}
            sources={brainPanelData.sources}
          />
        </>
      ) : null}
      {requestedTab === "brain" && tab !== "brain" ? (
        <p className="mb-4 text-sm text-mute" role="status">
          {tBrain("tabUnavailable")}
        </p>
      ) : null}
      {tab === "mcps" ? (
        <McpPanel
          bindings={mcpPanelData.bindings}
          isAdmin={isAdmin}
          packageScopes={isAdmin ? mcpHub.packageScopes : []}
          platformCandidates={mcpPanelData.platformCandidates}
          projectServers={mcpPanelData.projectServers}
          requirements={mcpHub.requirements}
          servers={isAdmin ? mcpHub.servers : []}
          slug={slug}
        />
      ) : null}
      {tab === "repo" ? (
        <RepoFilesPanel
          branches={branchOptions}
          canFetch={isAdmin}
          canReadRepoFiles={canReadRepoFiles}
          currentRef={currentRef}
          file={file}
          labels={filesLabels}
          mainBranch={project.mainBranch}
          projectId={project.id}
          repoPath={project.repoPath}
          slug={slug}
        />
      ) : null}
      {tab === "packages" ? (
        <>
          <ProjectPackagesSection
            attachments={await getProjectPackageAttachments(project.id, {
              includeAffectedProjectCount: canTrustPackages,
            })}
            availableInstalls={await getAvailablePackageInstalls()}
            canTrust={canTrustPackages}
            declarations={declarations}
            isAdmin={isAdmin}
            slug={slug}
          />
          <ProjectLocalPackages
            localPackages={await getProjectLocalPackages(project.id)}
          />
          <ProjectPackageContents
            contents={await getProjectPackageContents(project.id)}
            slug={slug}
          />
        </>
      ) : null}
      {tab === "integrations" ? (
        <IntegrationsPanel
          audit={
            tokenAudit
              ? {
                  ...tokenAudit,
                  pageSize: TOKEN_AUDIT_PAGE_SIZE,
                  filters: {
                    tokenId: auditFilters.tokenId,
                    result: auditFilters.result,
                  },
                  tokenOptions: integrationsTokens.map((tok) => ({
                    id: tok.id,
                    name: tok.name,
                  })),
                }
              : null
          }
          isAdmin={isAdmin}
          slug={slug}
          tokens={integrationsTokens}
        />
      ) : null}
      {tab === "automations" ? (
        <AutomationsPanel
          canManage={canAct}
          initialPage={automationsPage}
          kind={automationKind}
          labels={{
            all: tAutomations("all"),
            agent: tAutomations("agent"),
            attention: tAutomations("attention"),
            cancel: tAutomations("cancel"),
            cancelConfirm: tAutomations("cancelConfirm"),
            cancelEdit: tAutomations("cancelEdit"),
            disambiguation: tAutomations("disambiguation"),
            edit: tAutomations("edit"),
            earlier: tAutomations("earlier"),
            empty: tAutomations("empty"),
            error: tAutomations("error"),
            errorLabels: {
              PRECONDITION: tAutomations("errors.PRECONDITION"),
              CONFIG: tAutomations("errors.CONFIG"),
              CONFLICT: tAutomations("errors.CONFLICT"),
              EXECUTOR_UNAVAILABLE: tAutomations("errors.EXECUTOR_UNAVAILABLE"),
              SPAWN: tAutomations("errors.SPAWN"),
              CRASH: tAutomations("errors.CRASH"),
            },
            manageAgent: tAutomations("manageAgent"),
            later: tAutomations("later"),
            lateByOne: tAutomations("lateByOne"),
            lateByOther: tAutomations("lateByOther"),
            loadMore: tAutomations("loadMore"),
            loadingMore: tAutomations("loadingMore"),
            oneTime: tAutomations("oneTime"),
            outcomeLabels: {
              created: tAutomations("outcomes.created"),
              rearmed: tAutomations("outcomes.rearmed"),
              claimed: tAutomations("outcomes.claimed"),
              retry_scheduled: tAutomations("outcomes.retry_scheduled"),
              cancelled: tAutomations("outcomes.cancelled"),
              launched: tAutomations("outcomes.launched"),
              failed: tAutomations("outcomes.failed"),
              queued: tAutomations("outcomes.queued"),
              refused: tAutomations("outcomes.refused"),
              deduplicated: tAutomations("outcomes.deduplicated"),
              suppressed: tAutomations("outcomes.suppressed"),
              dispatching: tAutomations("outcomes.dispatching"),
              queued_pending: tAutomations("outcomes.queued_pending"),
              catchup_queued: tAutomations("outcomes.catchup_queued"),
              skipped_task_busy: tAutomations("outcomes.skipped_task_busy"),
              skipped_cap: tAutomations("outcomes.skipped_cap"),
              skipped_target_terminal: tAutomations(
                "outcomes.skipped_target_terminal",
              ),
              skipped_crashed: tAutomations("outcomes.skipped_crashed"),
              skipped_flagged: tAutomations("outcomes.skipped_flagged"),
              skipped_blocked: tAutomations("outcomes.skipped_blocked"),
              skipped_unconfigured: tAutomations(
                "outcomes.skipped_unconfigured",
              ),
              launch_failed: tAutomations("outcomes.launch_failed"),
              incompatible_disabled: tAutomations(
                "outcomes.incompatible_disabled",
              ),
            },
            recurring: tAutomations("recurring"),
            runNow: tAutomations("runNow"),
            save: tAutomations("save"),
            saving: tAutomations("saving"),
            scheduledLocalTime: tAutomations("scheduledLocalTime"),
            stateLabels: {
              Scheduled: tAutomations("states.Scheduled"),
              Dispatching: tAutomations("states.Dispatching"),
              RetryWaiting: tAutomations("states.RetryWaiting"),
              Launched: tAutomations("states.Launched"),
              Failed: tAutomations("states.Failed"),
              Cancelled: tAutomations("states.Cancelled"),
              Enabled: tAutomations("states.Enabled"),
              Disabled: tAutomations("states.Disabled"),
            },
            timezone: tAutomations("timezone"),
            title: tAutomations("title"),
            viewRun: tAutomations("viewRun"),
          }}
          slug={slug}
          unavailable={
            automationsPage === null ? <RunSourceUnavailable /> : null
          }
        >
          {automationsPage ? (
            <SchedulesPanel
              canManage={canAct}
              schedules={await listProjectSchedules(project.id)}
              slug={slug}
              tasks={(await listTaskDTOs(project.id)).map((task) => ({
                id: task.id,
                title: task.title,
                status: task.status,
              }))}
            />
          ) : null}
        </AutomationsPanel>
      ) : null}
      {tab === "agents" ? (
        <>
          <Link
            className="mb-4 inline-block text-sm underline"
            href={`/specialist-assignments?project=${encodeURIComponent(slug)}`}
          >
            {(await getTranslations("specialistAssignments"))("title")}
          </Link>
          <AgentsAttachPanelLoader
            canManage={isAdmin}
            canReadRepoFiles={canReadRepoFiles}
            mcpRequirements={mcpHub.requirements}
            projectId={project.id}
            runners={pageData.runners
              .filter((runner) => runner.enabled)
              .map((runner) => ({ id: runner.id, label: runner.label }))}
            slug={slug}
          />
        </>
      ) : null}
      {tab === "members" ? (
        <ProjectMembersPanel
          canManage={isAdmin}
          members={(await listProjectMembers(project.id)).map((m) => ({
            ...m,
            createdAt: m.createdAt.toISOString(),
          }))}
          selfUserId={user.id}
          slug={slug}
        />
      ) : null}
      {tab === "webhooks" ? (
        <WebhooksPanel canWrite={canAct} slug={slug} />
      ) : null}
      {tab === "settings" &&
      declarations.some(
        (d) => d.state === "failed" || d.state === "recovery_required",
      ) ? (
        <section className="mb-4">
          <h3 className="font-bold">{tDependencies("needsAttention")}</h3>
          <ul>
            {declarations
              .filter(
                (d) => d.state === "failed" || d.state === "recovery_required",
              )
              .map((d) => (
                <li key={d.id}>
                  <Link
                    className="underline"
                    href={`/projects/${slug}?tab=packages#dependency-${d.id}`}
                  >
                    {d.ref} · {tDependencies(`kinds.${d.kind}`)}
                  </Link>
                </li>
              ))}
          </ul>
        </section>
      ) : null}
      {tab === "settings" ? (
        <SettingsPanel
          actorUserId={user.id}
          data={pageData}
          isAdmin={isAdmin}
        />
      ) : null}
    </>
  );
}

// Project the stored `recommended` jsonb (faithful to the .md frontmatter, snake
// `branch_base`) to the panel's camelCase view shape — mirrors
// admin-shared.ts `projectRecommended` (the GET-route DTO path).
function workspacePageLimit(value: string | undefined): number {
  const count = Number(value);

  return Number.isSafeInteger(count) && count > 0 ? Math.min(count, 100) : 1;
}

function Count({
  value,
  label,
  tone,
}: {
  value: number;
  label: string;
  tone?: "needs" | "flight";
}): ReactElement {
  const numTone =
    tone === "needs"
      ? "text-amber"
      : tone === "flight"
        ? "text-accent-4"
        : "text-ink";
  const lblTone =
    tone === "needs"
      ? "text-amber"
      : tone === "flight"
        ? "text-accent-4"
        : "text-mute";

  return (
    <div className="flex items-baseline gap-1 rounded-md border border-line px-2 py-1 font-mono">
      <span
        className={`text-sm font-bold leading-none tracking-[-0.01em] ${numTone}`}
      >
        {value}
      </span>
      <span className={`text-[10px] font-semibold ${lblTone}`}>{label}</span>
    </div>
  );
}
