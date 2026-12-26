import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type {
  ScratchLaunchInput,
  ScratchUploadedFileInput,
} from "@/lib/scratch-runs/types";
import type {
  LaunchPersistState,
  ReadyPreflight,
  StagedLaunchArgs,
  StagedLaunchOpts,
} from "./project-launch-persist";

import { scratchPlacementRefusals } from "./project-launch-helpers";
import { launchLocalScratchAndStartSession } from "./project-launch-local";
import {
  persistScratchRunWithReplayCatch,
  preflightScratchLaunch,
} from "./project-launch-persist";
import {
  buildScratchLaunchResponse,
  log,
  type ScratchRunResponse,
} from "./service-types";

import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { selectInteractiveProjectHost } from "@/lib/execution-host/project-placement";
import { hostForSelection } from "@/lib/execution-host/resolver";
import {
  launchProgress,
  type LaunchProgressEvent,
} from "@/lib/runs/launch-progress";

async function* launchAddressedScratch(
  ctx: ReadyPreflight,
  state: LaunchPersistState,
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const {
    db,
    args,
    opts,
    project,
    effectiveVisibility,
    hosts,
    placementPolicy,
    runnerIds,
    workspaceDemand,
    policy,
    runId,
    branch,
    observeBase,
    baseCommit,
    name,
  } = ctx;

  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      const reservation = await persistScratchRunWithReplayCatch(
        ctx,
        state,
        null,
      );

      if (typeof reservation !== "string") return reservation;
      break;
    } catch (error) {
      if (
        placementPolicy?.kind !== "anyEligible" ||
        attempt === 3 ||
        !isMaisterError(error) ||
        error.code !== "EXECUTOR_UNAVAILABLE" ||
        !scratchPlacementRefusals.has(String(error.details?.reason))
      )
        throw error;
    }
    state.candidate = await selectInteractiveProjectHost(
      db,
      project.id,
      runnerIds,
      placementPolicy,
      workspaceDemand,
    );
    state.placementHost = await hostForSelection(db, state.candidate.hostId, {
      transport: hosts.transport,
    });
    if ((await observeBase(state.placementHost)) !== baseCommit)
      throw new MaisterError(
        "CONFLICT",
        "The other supervisor observed a different Scratch base commit",
        { details: { reason: "launch_workspace_changed" } },
      );
  }

  yield launchProgress("precondition");
  yield launchProgress("workspace_preparing", undefined, {
    runId,
    dialogUrl: `/scratch-runs/${runId}`,
  });
  runEventWakeBus.wakeProjection();

  return buildScratchLaunchResponse({
    runId,
    projectId: project.id,
    name,
    runStatus: "Pending",
    dialogStatus: "Starting",
    branchName: branch,
    baseBranch: args.body.baseBranch,
    baseCommit,
    policy,
    visibility: effectiveVisibility,
  });
}

// Phase 6 (FR-F1/F2): the staged launch. Runs every precondition up to the
// first `yield "precondition"`, so the route can drive ONE `.next()` and turn
// a head-check failure into a JSON error (status preserved) BEFORE committing
// to a `text/event-stream` response. Once past `precondition`, each side-effect
// boundary yields a progress event and the final `return` is the result frame.
export async function* launchScratchRunStaged(
  args: StagedLaunchArgs,
  opts: StagedLaunchOpts = {},
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const db = getDb();
  const preflight = await preflightScratchLaunch(db, args, opts);

  if (preflight.kind === "replayed") return preflight.response;

  const state: LaunchPersistState = {
    placementHost: preflight.placementHost,
    candidate: preflight.candidate,
    preCreateIntent: preflight.preCreateIntent,
    resolvedBrainContext: true,
    launchCaptureId: null,
  };

  if (preflight.hostPreparesWorkspace) {
    return yield* launchAddressedScratch(preflight, state);
  }

  return yield* launchLocalScratchAndStartSession(preflight, state);
}

/** The first prompt is frozen by session_ready; a process restart redrives it through the continuation worker. */
export async function launchScratchUntilReady(
  args: Parameters<typeof launchScratchRunStaged>[0],
  opts: { executionHosts?: ExecutionHosts } = {},
): Promise<{ runId: string }> {
  const launch = launchScratchRunStaged(args, opts);
  let step = await launch.next();

  while (!step.done) {
    const { stage, runId } = step.value;

    if (stage === "session_ready" && runId) {
      void completeScratchLaunch(launch).catch((error: unknown) => {
        log.warn(
          { runId, code: isMaisterError(error) ? error.code : "CRASH" },
          "scratch-branch-dispatch-failed",
        );
      });

      return { runId };
    }
    step = await launch.next();
  }

  return { runId: step.value.runId };
}

export const launchCheckpointBranchUntilReady = launchScratchUntilReady;

export async function completeScratchLaunch(
  launch: ReturnType<typeof launchScratchRunStaged>,
  onProgress?: (event: LaunchProgressEvent) => void,
): Promise<ScratchRunResponse> {
  let step = await launch.next();

  while (!step.done) {
    onProgress?.(step.value);
    step = await launch.next();
  }

  return step.value;
}

// Back-compat drain: non-route callers get a Promise<ScratchRunResponse>;
// `onProgress` observes stages without driving the generator directly.
export async function launchScratchRun(
  args: {
    body: ScratchLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    userId: string;
  },
  opts: {
    onProgress?: (ev: LaunchProgressEvent) => void;
    signal?: AbortSignal;
    executionHosts?: ExecutionHosts;
  } = {},
): Promise<ScratchRunResponse> {
  const gen = launchScratchRunStaged(args, {
    signal: opts.signal,
    executionHosts: opts.executionHosts,
  });

  return completeScratchLaunch(gen, opts.onProgress);
}
