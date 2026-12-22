import type { ProjectPageData } from "@/lib/queries/project";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import clsx from "clsx";

import { TaskQualificationSettingsControl } from "@/components/board/panels/task-qualification-settings-control";
import { DeliveryPolicySettingsControl } from "@/components/board/panels/delivery-policy-settings-control";
import { FlowRunnerReconfigurationControl } from "@/components/board/panels/flow-runner-reconfiguration-control";
import { ProjectGitSettingsControl } from "@/components/board/panels/project-git-settings-control";
import { ProjectBrainSettingsControl } from "@/components/board/panels/project-brain-settings-control";
import {
  getBrainProjectConfig,
  type BrainAutonomyPolicy,
} from "@/lib/brain/autonomy";
import { ProjectIsolationSettings } from "@/components/settings/execution-isolation-settings";
import { isolationState } from "@/lib/execution-isolation/settings";
import { ProjectRunnerSettingsControl } from "@/components/board/panels/project-runner-settings-control";
import { ProjectExecutionHostSettings } from "@/components/board/panels/project-execution-host-settings";
import { QueueSettingsControl } from "@/components/board/panels/queue-settings-control";
import { AutoPromotionSettingsControl } from "@/components/board/panels/auto-promotion-settings-control";
import { AutonomousCompletionSettings } from "@/components/board/panels/autonomous-completion-settings";
import { loadProjectSettingsPanelExtras } from "@/lib/queries/project-settings-panel";
import { redactUrl } from "@/lib/repo-source";
import { resolveEdgeDrain } from "@/lib/tasks/queue-settings";

export interface SettingsPanelProps {
  data: ProjectPageData;
  isAdmin: boolean;
  actorUserId: string;
}

export async function SettingsPanel({
  data,
  isAdmin,
  actorUserId,
}: SettingsPanelProps): Promise<ReactElement> {
  const [t, tCommon, tBoard] = await Promise.all([
    getTranslations("nav"),
    getTranslations("common"),
    getTranslations("board"),
  ]);

  const {
    project,
    defaultAgent,
    defaultRunnerLabel,
    defaultRunnerSource,
    defaultRunnerId,
    effectiveDefaultRunnerId,
    flowRunnerRemaps,
    flows,
    runners,
  } = data;

  const isRemoteProject = project.repoPath === null;
  let remotesUnavailable = false;
  let gitRemotes: RemoteItem[] = [];
  let brainAutonomyDefaults: BrainAutonomyPolicy = {};
  let brainHomeResolution: BrainHomeResolution = {};
  let brainProjectionFlowId: string | null = null;
  let brainIndexingProfile: BrainIndexingProfile = "docs";

  if (isAdmin) {
    if (project.repoPath !== null) {
      try {
        gitRemotes = await listProjectRemotes(project.repoPath);
        await reconcileOriginRepoUrl({
          db: getDb(),
          project: {
            id: project.id,
            repoPath: project.repoPath,
            repoUrl: project.repoUrl,
            executionHostSourceRevision: project.executionHostSourceRevision,
          },
        });
      } catch (error) {
        if (
          !isMaisterError(error) ||
          !["EXECUTOR_UNAVAILABLE", "CONFLICT", "UNAUTHORIZED"].includes(
            error.code,
          )
        )
          throw error;
        remotesUnavailable = true;
        gitRemotes = [];
      }
    } else {
      try {
        const selection = await remoteRepositorySelection(getDb(), {
          projectId: project.id,
          actorId: actorUserId,
          branch: project.mainBranch,
          visibility: "shared",
        });

        remoteCommit = selection.commit;
      } catch (error) {
        if (!repositoryUnavailable(error)) throw error;
        remotesUnavailable = true;
      }
    }

    try {
      const brainProjectConfig = await getBrainProjectConfig(
        getDb() as any,
        project.id,
      );

      brainAutonomyDefaults = brainProjectConfig.autonomyDefaults;
      brainHomeResolution = brainProjectConfig.homeResolution;
      brainProjectionFlowId = brainProjectConfig.projectionFlowId;
      brainIndexingProfile = brainProjectConfig.indexingProfile;
    } catch {
      brainAutonomyDefaults = {};
      brainHomeResolution = {};
      brainProjectionFlowId = null;
      brainIndexingProfile = "docs";
    }
  }

  const rows: { k: string; d: string; v: string }[] = [
    ...(isAdmin
      ? []
      : [
          {
            k: tBoard("defaultAgent"),
            d: tBoard("defaultAgentDesc"),
            v: defaultRunnerLabel
              ? `${defaultAgent ?? "—"} · ${defaultRunnerLabel} · ${
                  defaultRunnerSource ?? "inherited"
                }`
              : "inherited",
          },
        ]),
    {
      k: tBoard("concurrency"),
      d: tBoard("concurrencyDesc"),
      v: process.env.MAISTER_MAX_CONCURRENT_RUNS ?? "6",
    },
    {
      k: tBoard("branchPrefix"),
      d: tBoard("branchPrefixDesc"),
      v: project.branchPrefix,
    },
    {
      k: tBoard("publicBranchTemplate"),
      d: tBoard("publicBranchTemplateDesc"),
      v: project.publicBranchTemplate,
    },
  ];

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-4">
        <h2 className="m-0 font-sans text-base font-bold tracking-[-0.01em] text-ink">
          {t("settings")}
        </h2>
        <span className="font-mono text-[10.5px] tracking-[0.02em] text-mute">
          {project.slug}
        </span>
      </div>
      {isAdmin ? (
        <DeliveryPolicySettingsControl
          defaultPolicy={project.deliveryPolicyDefault ?? null}
          projectMainBranch={project.mainBranch}
          projectSlug={project.slug}
        />
      ) : null}
      {isAdmin ? <ProjectExecutionHostSettings slug={project.slug} /> : null}
      {isAdmin ? (
        <ProjectRunnerSettingsControl
          defaultRunnerId={defaultRunnerId}
          defaultRunnerSource={defaultRunnerSource}
          effectiveDefaultRunnerId={effectiveDefaultRunnerId}
          projectSlug={project.slug}
          runners={runners}
        />
      ) : null}
      {isAdmin ? (
        <div className="mb-4 rounded-[8px] border border-line bg-paper px-[18px] py-[15px]">
          <ProjectIsolationSettings
            initial={isolationState(project)}
            slug={project.slug}
          />
        </div>
      ) : null}
      {isAdmin ? (
        <FlowRunnerReconfigurationControl
          projectSlug={project.slug}
          remaps={flowRunnerRemaps}
          runners={runners}
        />
      ) : null}
      {isAdmin ? (
        <>
          <TaskQualificationSettingsControl
            baseline={project.taskQualificationBaseline}
            override={project.taskQualificationOverride}
            slug={project.slug}
          />
          <QueueSettingsControl
            envEdgeDrainDefault={resolveEdgeDrain({ taskQueueSettings: null })}
            projectSlug={project.slug}
            taskQueueSettings={project.taskQueueSettings ?? null}
          />
        </>
      ) : null}
      {isAdmin ? (
        <>
          <AutoPromotionSettingsControl
            config={project.autoPromotion ?? null}
            projectSlug={project.slug}
          />
          <AutonomousCompletionSettings
            revision={project.autonomousCompletionRevision}
            settings={project.autonomousCompletion}
            slug={project.slug}
          />
        </>
      ) : null}
      {isAdmin ? (
        <ProjectGitSettingsControl
          actorUserId={actorUserId}
          exportRevision={project.configExportRevision.toString()}
          isRemoteProject={isRemoteProject}
          mainBranch={project.mainBranch}
          projectSlug={project.slug}
          remoteCommit={remoteCommit}
          remotes={gitRemotes}
          remotesUnavailable={remotesUnavailable}
          savedOrigin={
            (isRemoteProject || remotesUnavailable) && project.repoUrl
              ? redactUrl(project.repoUrl)
              : null
          }
          syncRunnerId={project.syncRunnerId ?? null}
          syncRunnerOptions={runners
            .filter(
              (runner) => runner.enabled && runner.readinessStatus === "Ready",
            )
            .map((runner) => ({ id: runner.id, label: runner.label }))}
          syncStrategyDefault={project.syncStrategyDefault ?? "rebase"}
        />
      ) : null}
      {isAdmin ? (
        <ProjectBrainSettingsControl
          ambientMemoryEnabled={project.ambientMemoryEnabled}
          autonomyDefaults={brainAutonomyDefaults}
          brainEnabled={project.brainEnabled ?? false}
          flows={flows}
          homeResolution={brainHomeResolution}
          indexingProfile={brainIndexingProfile}
          knowledgeLanguage={project.knowledgeLanguage}
          projectionFlowId={brainProjectionFlowId}
          projectSlug={project.slug}
          suggestLessonsFromTaskRuns={!!project.lessonSuggestionGeneration}
        />
      ) : null}
      <div className="flex flex-col gap-px overflow-hidden rounded-xl border border-line bg-line">
        {rows.map((row) => (
          <div
            key={row.k}
            className="flex items-center justify-between gap-4 bg-paper px-[18px] py-[15px]"
          >
            <div>
              <div className="text-[13px] font-semibold tracking-[-0.005em] text-ink">
                {row.k}
              </div>
              <div className="mt-[3px] font-mono text-[10.5px] tracking-[0.02em] text-mute">
                {row.d}
              </div>
            </div>
            <div className="inline-flex items-center gap-2 font-mono text-[11.5px] font-semibold text-ink-2">
              {row.v}
              {isAdmin ? (
                <span
                  aria-disabled
                  className={clsx(
                    "cursor-not-allowed font-mono text-[10px] font-bold tracking-[0.04em] text-amber opacity-50",
                  )}
                  // FIXME: no settings-write API in POC — control is inert.
                  title="admin"
                >
                  {tCommon("change")}
                </span>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
