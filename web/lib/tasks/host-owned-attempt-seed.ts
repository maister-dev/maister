import "server-only";

import type { workspaces } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import pino from "pino";

import { parseRetainedArchiveRef } from "../../../runtime/workspace-prepare";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { getHostById } from "@/lib/execution-host/hosts";
import {
  readAddressedWorkspaceStatus,
  resolveAddressedSnapshotRevision,
} from "@/lib/execution-host/workspace-preparation";

const log = pino({ name: "host-owned-attempt-seed", level: process.env.LOG_LEVEL ?? "info" });

export type CommittedAttemptSeed = Readonly<{ headSha: string; preservedSnapshotRef: string | null }>;

/** Code delivery hosts prepare detached worktrees. Only claim a preserved branch
 * for a branch checkout, and let launch resolution prove the exact commit. */
export function hostOwnedAttemptSeed(
  ws: Pick<typeof workspaces.$inferSelect, "branch" | "executionWorkspaceId" | "workspaceGeneration">,
  status: Awaited<ReturnType<typeof readAddressedWorkspaceStatus>>,
): CommittedAttemptSeed {
  if (status.workingTree === "dirty") {
    throw new MaisterError("PRECONDITION", "Preserve changes on the owning host before starting a new attempt", {
      details: { reason: "unpreserved_workspace_changes" },
    });
  }
  const head = status.workspace.observedCommit;
  if (
    status.workingTree !== "clean" ||
    status.workspace.mode !== "ownWorktree" ||
    (status.headState !== "detached" && status.headState !== "branch") ||
    status.workspace.handle !== ws.executionWorkspaceId ||
    status.workspace.generation !== ws.workspaceGeneration ||
    !head || (status.headState === "branch" && !ws.branch)
  ) {
    throw new MaisterError("PRECONDITION", "The owning host could not verify the original Run checkout", {
      details: { reason: "worktree_seed_unavailable" },
    });
  }
  return {
    headSha: head.toLowerCase(),
    preservedSnapshotRef: status.headState === "branch" ? `refs/heads/${ws.branch}` : null,
  };
}

function unavailableSeed(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "Verify the preserved checkout or publish the committed changes on the owning host before starting a new attempt",
    { details: { reason: "seed_preservation_unavailable" } },
  );
}

/** An internal checkout branch does not establish that a new checkout can
 * reproduce its bytes. Bind the exact ref that the owning host verified. */
export async function verifyHostOwnedAttemptSeed(
  db: Db,
  ws: typeof workspaces.$inferSelect,
  projectId: string,
  mainBranch: string,
): Promise<CommittedAttemptSeed> {
  const live = ws.removedAt
    ? null
    : hostOwnedAttemptSeed(ws, await readAddressedWorkspaceStatus(db, ws));
  const headSha = live?.headSha ?? ws.archivedCommit?.toLowerCase();

  if (!headSha || !ws.executionHostId || ws.projectId !== projectId)
    throw unavailableSeed();
  const host = await getHostById(db, ws.executionHostId);

  if (!host) throw unavailableSeed();
  const transport = transportForExecutionHost(host);
  const archive = ws.archivedBranch && parseRetainedArchiveRef(ws.archivedBranch);

  if (!live || (archive && ws.archivedCommit?.toLowerCase() === headSha)) {
    if (
      !archive || !ws.archivedBranch ||
      archive.handle !== ws.executionWorkspaceId ||
      archive.generation !== ws.workspaceGeneration ||
      ws.preservationOutcome !== "snapshot_created"
    ) throw unavailableSeed();

    await resolveAddressedSnapshotRevision(projectId, ws.archivedBranch, headSha, transport);

    return { headSha, preservedSnapshotRef: ws.archivedBranch };
  }

  const refs = new Set([
    ...(ws.publishedBranch ? [`refs/heads/${ws.publishedBranch}`] : []),
    `refs/heads/${ws.baseBranch ?? mainBranch}`,
  ]);

  for (const ref of refs) {
    try {
      await resolveAddressedSnapshotRevision(projectId, ref, headSha, transport);

      return { headSha, preservedSnapshotRef: ref };
    } catch (error) {
      log.warn({
        workspaceId: ws.id, hostId: host.id,
        code: isMaisterError(error) ? error.code : "revision_unavailable",
      }, "[FIX:DAC-09] candidate ref could not prove successor seed custody");
      if (isMaisterError(error) && error.code === "ACP_PROTOCOL") throw error;
    }
  }

  throw unavailableSeed();
}
