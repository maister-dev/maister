import "server-only";

import type { RemoteItem } from "@/components/board/panels/project-git-settings-control";
import type { BrainAutonomyPolicy } from "@/lib/brain/autonomy";
import type { BrainHomeResolution } from "@/lib/brain/home-resolution";
import type { BrainIndexingProfile } from "@/lib/brain/indexing-profiles";
import type { Db } from "@/lib/execution-host/db";
import type { ProjectPageData } from "@/lib/queries/project";

import { getBrainProjectConfig } from "@/lib/brain/autonomy";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  remoteRepositorySelection,
  repositoryUnavailable,
} from "@/lib/execution-host/project-repository-view";
import { listProjectRemotes, reconcileOriginRepoUrl } from "@/lib/git-remotes";

export type ProjectSettingsPanelExtras = {
  remoteCommit: string | null;
  remotesUnavailable: boolean;
  gitRemotes: RemoteItem[];
  brainAutonomyDefaults: BrainAutonomyPolicy;
  brainHomeResolution: BrainHomeResolution;
  brainProjectionFlowId: string | null;
  brainIndexingProfile: BrainIndexingProfile;
};

export async function loadProjectSettingsPanelExtras(
  project: ProjectPageData["project"],
  isAdmin: boolean,
  actorUserId: string,
  db: Db = getDb(),
): Promise<ProjectSettingsPanelExtras> {
  let remoteCommit: string | null = null;
  let remotesUnavailable = false;
  let gitRemotes: RemoteItem[] = [];
  let brainAutonomyDefaults: BrainAutonomyPolicy = {};
  let brainHomeResolution: BrainHomeResolution = {};
  let brainProjectionFlowId: string | null = null;
  let brainIndexingProfile: BrainIndexingProfile = "docs";

  if (!isAdmin) {
    return {
      remoteCommit,
      remotesUnavailable,
      gitRemotes,
      brainAutonomyDefaults,
      brainHomeResolution,
      brainProjectionFlowId,
      brainIndexingProfile,
    };
  }

  if (project.repoPath !== null) {
    try {
      gitRemotes = await listProjectRemotes(project.repoPath);
      await reconcileOriginRepoUrl({
        db,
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
      ) {
        throw error;
      }
      remotesUnavailable = true;
      gitRemotes = [];
    }
  } else {
    try {
      const selection = await remoteRepositorySelection(db, {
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
    const brainProjectConfig = await getBrainProjectConfig(db, project.id);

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

  return {
    remoteCommit,
    remotesUnavailable,
    gitRemotes,
    brainAutonomyDefaults,
    brainHomeResolution,
    brainProjectionFlowId,
    brainIndexingProfile,
  };
}
