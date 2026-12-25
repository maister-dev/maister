import "server-only";

import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { RepositoryReader } from "@/lib/execution-host/repository-read-authority";

import { eq } from "drizzle-orm";
import pino from "pino";

import { executionHosts } from "@/lib/db/schema";
import { transportForSelectedHostId } from "@/lib/execution-host/default-transport";
import { observeRemoteRepositoryRevision } from "@/lib/execution-host/project-repository-view";
import { resolveAddressedWorkspaceRevision } from "@/lib/execution-host/workspace-preparation";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { resolveBaseCommit } from "@/lib/worktree";

const log = pino({
  name: "tasks.qualification-source",
  level: process.env.LOG_LEVEL ?? "info",
});

type Scope = Readonly<{
  projectId: string;
  repoPath: string | null;
  branch: string;
  hostId?: string | null;
  pinnedCommit?: string | null;
  transport?: ExecutionHostTransport;
}>;
type Proof = Readonly<{
  commit: string;
  tipCommit?: string;
  pin?: RepositoryReader;
  verify?: (tx: Db) => Promise<void>;
}>;

// Background admission verifies only a shared head. Repository content always
// requires a reader, including file evidence attached to a human assessment.
export async function qualificationSource(
  db: Db,
  scope: Scope,
  actorId?: string | null,
): Promise<Proof> {
  const { projectId, branch, repoPath, hostId, pinnedCommit, transport } =
    scope;

  if (hostId) {
    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, hostId));
    if (host && usesHostWorkspacePreparation(host)) {
      if (host.kind === "outbound") {
        const { revision, tipCommit, verify } =
          await observeRemoteRepositoryRevision(db, {
            projectId,
            hostId: host.id,
            actorId: actorId ?? null,
            branch,
            ...(pinnedCommit ? { commit: pinnedCommit } : {}),
            visibility: "shared",
          });
        log.info(
          {
            projectId,
            hostId: host.id,
            hostKind: host.kind,
            sourceRevision: revision.commit,
          },
          "observed qualification source revision on outbound supervisor",
        );
        return {
          commit: revision.commit,
          tipCommit,
          verify,
          ...(actorId ? { pin: { ...revision, actorId } } : {}),
        };
      }

      const visibleName = await db.transaction((tx) =>
        assertAddressedScratchBaseVisible({
          db: tx,
          projectId,
          viewerUserId: null,
          baseBranch: branch,
        }),
      );
      const ref = `refs/heads/${visibleName}`;
      const selectedTransport =
        transport ?? (await transportForSelectedHostId(db, host.id));
      const observed = await resolveAddressedWorkspaceRevision(
        projectId,
        ref,
        pinnedCommit ?? undefined,
        selectedTransport,
      );
      log.info(
        {
          projectId,
          hostId: host.id,
          hostKind: host.kind,
          sourceRevision: observed.commit,
        },
        "observed qualification source revision on direct selected supervisor",
      );
      return {
        commit: pinnedCommit ?? observed.commit,
        tipCommit: observed.commit,
      };
    }
  }

  if (repoPath !== null) {
    const commit = await resolveBaseCommit({
      projectRepoPath: repoPath,
      baseRef: branch,
    });
    return { commit, tipCommit: commit };
  }

  const { revision, tipCommit, verify } = await observeRemoteRepositoryRevision(
    db,
    {
      projectId,
      actorId: actorId ?? null,
      branch,
      ...(pinnedCommit ? { commit: pinnedCommit } : {}),
      visibility: "shared",
    },
  );
  return {
    commit: revision.commit,
    tipCommit,
    verify,
    ...(actorId ? { pin: { ...revision, actorId } } : {}),
  };
}
