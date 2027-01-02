import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  flowPlacement,
  enrolledLaunchRunnerPreview,
} from "@/lib/execution-host/project-placement";
import type { resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import type { resolvePolicy } from "@/lib/tasks/launch-placement-policy";
import type { AssignedPreviewRefusal } from "@/lib/tasks/launch-preview-refusal";
import type { LaunchSelection } from "@/lib/tasks/launch-options-flows";

import { eq } from "drizzle-orm";
import pino from "pino";

import { executionHosts } from "@/lib/db/schema";
import { enrolledLaunchRunnerPreview as previewEnrolledRunners } from "@/lib/execution-host/project-placement";
import {
  bindTaskLaunchPlacementToken,
  previewDirectHostIds,
} from "@/lib/execution-host/project-preference";
import { launchBranches } from "@/lib/execution-host/project-repository-view";
import { detectAvailablePackageVersions } from "@/lib/local-packages/versions";
import { taskLaunchBranchesVisible } from "@/lib/tasks/launch-agent-resolution";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { captureTaskLaunchFlowAssetsFromRevision } from "@/lib/tasks/launch-flow-assets";
import { previewTaskIsolation } from "@/lib/tasks/launch-isolation";
import { assignedPreviewRefusal } from "@/lib/tasks/launch-options-flows";
import {
  composeTaskLaunchSettingsToken,
  launchRefusal,
  taskLaunchPolicyNeutralPreview,
} from "@/lib/tasks/launch-resolution";
import { launchSourceHostIds } from "@/lib/tasks/launch-source-authority";
import { activeVersionedTaskLaunch, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";

const log = pino({
  name: "api-runs-launch-options",
  level: process.env.LOG_LEVEL ?? "info",
});

export type FinalizableLaunchOptions = {
  readonly selectedFlowRevisionId: string | null;
  readonly enabledFlowRevisionId: string | null;
  readonly selectedProjectRunnerIds: string[];
  readonly defaultBaseBranch: string;
  readonly task: Readonly<{ id: string; projectId: string }>;
  readonly launchability: {
    readonly launchable: boolean;
    readonly reason: string;
    readonly incompatibilityReason: string | null;
    readonly blockers: ReadonlyArray<Readonly<{ kind: string; label: string }>>;
  };
  readonly relaunch: {
    readonly launchable: boolean;
    readonly reason: string;
    readonly incompatibilityReason: string | null;
  };
  readonly assignedAgent?: Readonly<{
    agentId: string;
    workspace: "none" | "repo_read" | "worktree";
    baseBranchFixed: boolean;
  }>;
};

export type LaunchOptionsReadSnapshot<
  TOptions extends FinalizableLaunchOptions = FinalizableLaunchOptions,
> = {
  readonly options: TOptions;
  readonly editor: {
    readonly placement: Awaited<ReturnType<typeof resolvePolicy>> | null;
  } | null;
  readonly placementFlow: ReturnType<typeof flowPlacement> | undefined;
  readonly previewFence: {
    readonly metadataToken: string | null;
    readonly revision: {
      readonly id: string;
      readonly manifestDigest: string;
      readonly installedPath: string;
    } | null;
  };
  readonly placement: Awaited<ReturnType<typeof resolveTaskLaunchPlacement>>;
  readonly localCapture: {
    readonly selection: LaunchSelection;
    readonly rawMetadata: string;
  } | null;
  readonly versioned: {
    readonly selection: LaunchSelection;
    readonly mainBranch: string;
  } | null;
  readonly enrolledChoices: ReadonlyArray<unknown>;
  readonly branchCursor: string | undefined;
  readonly projectId: string;
  readonly repoPath: string | null;
};

/** Existing requests stay visible when a new launch cannot mint a settings token. */
export async function readLaunchTracking(
  db: Db,
  projectId: string,
  viewer: Readonly<{ userId: string; taskId: string }>,
) {
  return db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(tx, projectId, viewer.userId, [
      "launchRun",
    ]);
    const discovery = await activeVersionedTaskLaunch(
      tx,
      projectId,
      viewer.taskId,
      "primary",
    );

    if (discovery === "competing") return { competingLaunch: true as const };
    const activeVersionedLaunch = discovery?.lifecycle;
    const receipt = activeVersionedLaunch?.receipt;
    const host = executionHosts;
    const [assignedHost] =
      receipt?.kind === "bound"
        ? await tx
            .select({ id: host.id, displayName: host.displayName })
            .from(host)
            .where(eq(host.id, receipt.actualExecutionHostId))
        : [];

    return {
      ...(activeVersionedLaunch ? { activeVersionedLaunch } : {}),
      ...(discovery ? { activeLaunchPlacement: discovery.placement } : {}),
      ...(assignedHost ? { assignedHost } : {}),
    };
  });
}

export async function finalizeLaunchOptions<
  TOptions extends FinalizableLaunchOptions,
>(
  db: Db,
  {
    options,
    editor,
    placementFlow,
    previewFence,
    placement,
    localCapture,
    versioned,
    enrolledChoices,
    branchCursor,
    projectId,
    repoPath,
  }: LaunchOptionsReadSnapshot<TOptions>,
  viewer: Readonly<{ userId: string; taskId: string }>,
) {
  // Only the trusted immutable reference leaves the transaction. Git/asset
  // reads cannot hold a database snapshot open.
  const trackingOnly = async (refusal?: AssignedPreviewRefusal) => {
    return {
      options: {
        ...options,
        ...(refusal && options.launchability.launchable
          ? {
              launchability: {
                ...options.launchability,
                launchable: false,
                reason: refusal,
              },
            }
          : {}),
        ...(await readLaunchTracking(db, projectId, viewer)),
        settingsToken: null,
        branches: [],
        branchesUnavailable: true,
        availablePackageVersions: [],
      },
      selectedFlowRevisionId: options.selectedFlowRevisionId,
      enabledFlowRevisionId: options.enabledFlowRevisionId,
    };
  };

  if (editor) {
    const hostId = editor.placement
      ? (
          await launchSourceHostIds(db, projectId, editor.placement, {
            directHostIds: previewDirectHostIds,
          })
        )[0]
      : placement?.selection.effectiveExecutionHostId;
    const result = await trackingOnly();
    const branchPage = await launchBranches(db, {
      projectId,
      actorId: viewer.userId,
      repoPath,
      hostId,
      addressed: !!editor.placement,
    });

    return {
      ...result,
      options: {
        ...result.options,
        ...branchPage,
        launchability: {
          ...options.launchability,
          launchable: false,
          reason: "editor_preview",
        },
        relaunch: {
          ...options.relaunch,
          launchable: false,
          reason: "editor_preview",
        },
      },
    };
  }
  if (previewFence.metadataToken === null) return trackingOnly();
  // Files may change between the snapshot and the final placement preview.
  let versionedPreview: Awaited<ReturnType<typeof taskLaunchV2Preview>> | null;
  let localPreview: Awaited<
    ReturnType<typeof taskLaunchPolicyNeutralPreview>
  > | null;

  try {
    versionedPreview = versioned
      ? await taskLaunchV2Preview(
          db,
          versioned.selection.taskId,
          versioned.selection,
        )
      : null;
    localPreview = localCapture
      ? await taskLaunchPolicyNeutralPreview(
          db,
          viewer.taskId,
          localCapture.selection,
        )
      : null;
  } catch (error) {
    if (!options.assignedAgent) throw error;

    return trackingOnly(assignedPreviewRefusal(error, options.task));
  }
  if (
    localPreview &&
    (localPreview.project.id !== projectId ||
      localPreview.rawMetadata !== localCapture?.rawMetadata)
  ) {
    throw launchRefusal("launch_settings_changed");
  }
  const localIsolation = localPreview
    ? await previewTaskIsolation(db, {
        projectId,
        slots: localPreview.isolationSlots,
        placement: null,
        flowRevisionId: localPreview.isolationFlowRevisionId,
      })
    : undefined;
  const workspace = options.assignedAgent
    ? {
        agentId: options.assignedAgent.agentId,
        readOnlyCheckout: options.assignedAgent.workspace === "repo_read",
        requiresRepositorySource: options.assignedAgent.workspace !== "none",
      }
    : placementFlow;
  const selectedHostRunner: Awaited<
    ReturnType<typeof enrolledLaunchRunnerPreview>
  > | null =
    workspace &&
    versionedPreview?.placement.kind === "pinned" &&
    options.selectedProjectRunnerIds.length > 0
      ? await previewEnrolledRunners(
          db,
          projectId,
          versionedPreview.placement.executionHostId,
          options.selectedProjectRunnerIds,
          workspace,
        )
      : null;
  const verifiedSource =
    versionedPreview &&
    (
      await launchSourceHostIds(db, projectId, versionedPreview.placement, {
        directHostIds: previewDirectHostIds,
      })
    )[0];
  const branchHostId =
    verifiedSource || placement?.selection.effectiveExecutionHostId;
  const [branchPage, availablePackageVersions, assets] = await Promise.all([
    launchBranches(db, {
      projectId,
      actorId: viewer.userId,
      repoPath,
      hostId: branchHostId ?? undefined,
      addressed: !!versioned,
      cursor: branchCursor,
    }),
    options.assignedAgent
      ? []
      : detectAvailablePackageVersions({ projectId, db }),
    !localPreview && previewFence.revision
      ? captureTaskLaunchFlowAssetsFromRevision(previewFence.revision)
      : null,
  ]);
  // An unavailable host can still accept deferred source verification. A
  // complete listing that excludes the immutable source cannot be launched.
  const missingFixedSource =
    options.assignedAgent?.workspace === "repo_read" &&
    options.assignedAgent.baseBranchFixed &&
    !branchPage.branchesUnavailable &&
    !taskLaunchBranchesVisible(branchPage.branches, options.defaultBaseBranch);

  if (missingFixedSource) {
    log.warn(
      {
        taskId: viewer.taskId,
        projectId,
        hostId: branchHostId,
        reason: "launch_target_unavailable",
      },
      "fixed report source absent from visible branches",
    );
  }

  return {
    options: {
      ...options,
      ...(await readLaunchTracking(db, projectId, viewer)),
      launchability:
        missingFixedSource && options.launchability.launchable
          ? {
              ...options.launchability,
              launchable: false,
              reason: "launch_target_unavailable",
            }
          : options.launchability,
      settingsToken: missingFixedSource
        ? null
        : (versionedPreview?.settingsToken ??
          localPreview?.metadataToken ??
          bindTaskLaunchPlacementToken(
            options.assignedAgent
              ? previewFence.metadataToken
              : composeTaskLaunchSettingsToken(
                  previewFence.metadataToken,
                  assets,
                ),
            placement,
          )),
      ...(localIsolation ? { isolation: localIsolation } : {}),
      ...(placement ? { executionHostSelection: placement.selection } : {}),
      ...(versionedPreview
        ? {
            placementV2: versionedPreview.placement,
            isolation: versionedPreview.isolation,
          }
        : {}),
      ...(versioned || enrolledChoices.length ? { selectedHostRunner } : {}),
      ...branchPage,
      availablePackageVersions,
    },
    selectedFlowRevisionId: options.selectedFlowRevisionId,
    enabledFlowRevisionId: options.enabledFlowRevisionId,
  };
}
