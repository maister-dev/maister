import "server-only";

import pino from "pino";

import { MaisterError } from "@/lib/errors";
import {
  fastForwardWorktreeToRef,
  fetchRemote,
  listRemotes,
  remoteTrackingRefExists,
} from "@/lib/worktree";

const log = pino({
  name: "rework-claim-ingest",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ReworkIngestSourceKind = "published" | "handoff" | "local";

export type ReworkIngestSourceRequest = {
  kind: "published" | "handoff";
  remote?: string | null;
};

export type ReworkIngestResult = {
  fastForwarded: boolean;
  before: string | null;
  after: string | null;
  // Which remote was actually fetched, or null when the ingest was a no-op.
  remote: string | null;
  // Which source was actually ingested (or "local" on a local-only no-op).
  source: ReworkIngestSourceKind;
  // Remote branch name ingested (without "<remote>/"), or null on local-only no-op.
  ingestedBranch: string | null;
};

export type ReworkIngestArgs = {
  runId: string;
  worktreePath: string;
  parentRepoPath: string;
  branch: string;
  // Legacy top-level remote field (ADR-160). Validated against the repo's ACTUAL remotes.
  remote?: string | null;
  // ADR-228: structured ingest source selection ("published" default | "handoff").
  source?: ReworkIngestSourceRequest | null;
  // ADR-181 D7: `workspaces.published_*` — once the branch is published under a
  // public name, the operator's pushes land THERE, not on `<remote>/<branch>`.
  published?: { remote: string; branch: string } | null;
  // ADR-228: server-recorded `workspaces.handoff_*` persisted by POST /handoff-branch.
  handoff?: { remote: string; branch: string } | null;
};

const DEFAULT_REMOTE = "origin";

/**
 * ADR-160 D4 + ADR-228: fetch + fast-forward ONLY.
 *
 * `git fetch <remote>` with no refspec (matching ADR-141, so `<remote>/<branch>`
 * really is refreshed), then a fast-forward of the run worktree's branch.
 * Divergence refuses `PRECONDITION` carrying the failing command, both SHAs,
 * ahead/behind counts, and copyable git instructions, and mutates nothing.
 *
 * Supports:
 * - `source.kind = "published"` (default): prefers `workspaces.published_*` (ADR-181),
 *   falling back to `<remote>/<branch>` (ADR-160).
 * - `source.kind = "handoff"`: strictly server-validated against `workspaces.handoff_*`.
 *
 * A missing remote or an absent upstream is a **no-op success** (`source: "local"`),
 * not a failure — the purely-local edit loop must still be able to return.
 *
 * Merge, rebase, and AI conflict resolution are deliberately out of scope; the
 * escape hatch is export → resolve elsewhere → push → return.
 */
export async function ingestForReworkReturn(
  args: ReworkIngestArgs,
): Promise<ReworkIngestResult> {
  const sourceKind = args.source?.kind ?? "published";
  const requested = args.source?.remote ?? args.remote ?? null;
  const remotes = await listRemotes({ projectRepoPath: args.parentRepoPath });

  log.debug(
    {
      runId: args.runId,
      sourceKind,
      requestedRemote: requested,
      remotes,
    },
    "[rework-ingest] resolving ingest target",
  );

  let remote: string | null;
  let targetBranch: string;
  let resolvedSource: "published" | "handoff";

  if (sourceKind === "handoff") {
    if (!args.handoff || !args.handoff.branch || !args.handoff.remote) {
      log.warn(
        { runId: args.runId },
        "[rework-ingest] handoff source requested without recorded handoff branch",
      );
      throw new MaisterError(
        "PRECONDITION",
        "No handoff branch has been recorded for this run. Create a handoff branch first or return from the published/local branch.",
        { details: { reason: "handoff_branch_not_recorded" } },
      );
    }

    if (requested !== null && requested !== args.handoff.remote) {
      log.warn(
        {
          runId: args.runId,
          requestedRemote: requested,
          handoffRemote: args.handoff.remote,
        },
        "[rework-ingest] requested remote mismatches recorded handoff remote",
      );
      throw new MaisterError(
        "PRECONDITION",
        `Requested remote "${requested}" does not match recorded handoff remote "${args.handoff.remote}".`,
        {
          details: {
            reason: "handoff_remote_mismatch",
            requestedRemote: requested,
            handoffRemote: args.handoff.remote,
          },
        },
      );
    }

    if (!remotes.includes(args.handoff.remote)) {
      log.warn(
        {
          runId: args.runId,
          handoffRemote: args.handoff.remote,
          remotes,
        },
        "[rework-ingest] recorded handoff remote not present in repository",
      );
      throw new MaisterError(
        "PRECONDITION",
        `unknown remote "${args.handoff.remote}" — this repository has: ${remotes.join(", ") || "(none)"}`,
      );
    }

    remote = args.handoff.remote;
    targetBranch = args.handoff.branch;
    resolvedSource = "handoff";
  } else {
    // Body-controlled value validated against a server-derived allow-list.
    if (requested !== null && !remotes.includes(requested)) {
      log.warn(
        { runId: args.runId, requestedRemote: requested, remotes },
        "[rework-ingest] unknown remote requested",
      );
      throw new MaisterError(
        "PRECONDITION",
        `unknown remote "${requested}" — this repository has: ${remotes.join(", ") || "(none)"}`,
      );
    }

    // The publication is where pushes land — unless the operator explicitly
    // named ANOTHER remote, which keeps the pre-ADR-181 `<remote>/<branch>` read.
    const publication =
      args.published &&
      remotes.includes(args.published.remote) &&
      (requested === null || requested === args.published.remote)
        ? args.published
        : null;

    remote =
      publication?.remote ??
      requested ??
      (remotes.includes(DEFAULT_REMOTE) ? DEFAULT_REMOTE : null);
    targetBranch = publication?.branch ?? args.branch;
    resolvedSource = "published";
  }

  log.debug(
    {
      runId: args.runId,
      sourceKind,
      requestedRemote: requested,
      resolvedRemote: remote,
      targetBranch,
    },
    "[rework-ingest] resolved target",
  );

  if (remote === null) {
    log.info(
      { runId: args.runId },
      "[rework-ingest] no remote configured — local-only return, nothing to ingest",
    );

    return {
      fastForwarded: false,
      before: null,
      after: null,
      remote: null,
      source: "local",
      ingestedBranch: null,
    };
  }

  await fetchRemote({ projectRepoPath: args.parentRepoPath, name: remote });

  const trackingRef = `${remote}/${targetBranch}`;

  if (!(await remoteTrackingRefExists(args.worktreePath, trackingRef))) {
    log.info(
      { runId: args.runId, remote, trackingRef },
      "[rework-ingest] branch has no upstream — nothing to ingest",
    );

    return {
      fastForwarded: false,
      before: null,
      after: null,
      remote,
      source: "local",
      ingestedBranch: null,
    };
  }

  const outcome = await fastForwardWorktreeToRef(
    args.worktreePath,
    trackingRef,
  );

  if (outcome.kind === "diverged") {
    log.warn(
      {
        runId: args.runId,
        remote,
        trackingRef,
        aheadBy: outcome.aheadBy,
        behindBy: outcome.behindBy,
      },
      "[rework-ingest] branch diverged from tracking ref",
    );
    throw new MaisterError(
      "PRECONDITION",
      `branch has diverged from ${trackingRef} — fast-forward only. Resolve it in the worktree and push, then return again.`,
      {
        details: {
          command: outcome.command,
          localSha: outcome.localSha,
          remoteSha: outcome.remoteSha,
          aheadBy: outcome.aheadBy,
          behindBy: outcome.behindBy,
          instructions: [
            `git -C ${args.worktreePath} fetch ${remote}`,
            `git -C ${args.worktreePath} rebase ${trackingRef}`,
            `git -C ${args.worktreePath} push --force-with-lease`,
          ],
        },
      },
    );
  }

  const result: ReworkIngestResult =
    outcome.kind === "fast_forwarded"
      ? {
          fastForwarded: true,
          before: outcome.before,
          after: outcome.after,
          remote,
          source: resolvedSource,
          ingestedBranch: targetBranch,
        }
      : {
          fastForwarded: false,
          before: outcome.sha,
          after: outcome.sha,
          remote,
          source: resolvedSource,
          ingestedBranch: targetBranch,
        };

  log.info(
    { runId: args.runId, branch: args.branch, ...result },
    "[rework-ingest] done",
  );

  return result;
}
