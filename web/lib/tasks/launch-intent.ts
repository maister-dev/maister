import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { C2ClaimGuard } from "@/lib/scheduler/c2-eligibility";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { TaskLaunchAuditContext } from "./launch-intent-authority";
import type { TaskLaunchRequest } from "./launch-schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type { TokenTaskLaunchPrincipal } from "./launch-token";
import type { TaskLaunchReceipt } from "./launch-types";

import pino from "pino";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { acceptTaskLaunch } from "./launch-intent-apply";
import {
  interactiveTaskLaunchAuthority,
  schedulerTaskLaunchAuthority,
  serverTaskLaunchAuthority,
  tokenTaskLaunchAuthority,
} from "./launch-intent-authority";
import { assertTaskLaunchServerSource } from "./launch-server-source";
import {
  assertTaskLaunchTokenAuthentication,
  assertTokenTaskLaunchPrincipal,
} from "./launch-token";

export { taskLaunchReceipt } from "./launch-receipt";
export { taskLaunchSettingsToken } from "./launch-resolution";
export {
  assertLegacyTaskLaunchPlacement,
  interactiveTaskLaunchAuthority,
  requiresVersionedTaskLaunchPlacement,
  schedulerTaskLaunchAuthority,
  taskLaunchPayloadDigest,
  tokenTaskLaunchAuthority,
  type LaunchAcceptanceAuthority,
  type PreparedTaskLaunch,
  type TaskLaunchAuditContext,
  type TaskLaunchPreparationOutcome,
  type VerifiedTaskLaunchSource,
} from "./launch-intent-authority";
export {
  acquireTaskLaunchKeyLock,
  assertAutomaticArmAvailable,
  commitTaskLaunchReplay,
  replayTaskLaunch,
  tryAcquireTaskLaunchKeyLock,
} from "./launch-intent-locks";
export {
  serverTaskLaunchRequest,
  taskLaunchHandoffSettingsPreview,
  taskLaunchHandoffSettingsToken,
} from "./launch-intent-settings";
export {
  prepareInteractiveTaskLaunchHandoff,
  prepareServerTaskLaunch,
  prepareTaskLaunchRequest,
} from "./launch-intent-prepare";
export {
  acceptTaskLaunch,
  applyPreparedTaskLaunch,
  commitPreparedTaskLaunch,
  promoteStoredTaskLaunch,
} from "./launch-intent-apply";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Closed producer adapters retain source identity while current qualification supplies automated admission. */
export async function acceptServerTaskLaunch(
  db: Db,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
  audit?: TaskLaunchAuditContext,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    serverTaskLaunchAuthority(source, request, audit),
    request,
    requestKey,
  );
}

/** Accept one explicit session action. No client-provided actor, source or flag can create its authority. */
export async function acceptInteractiveTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    interactiveTaskLaunchAuthority(principal),
    request,
    requestKey,
  );
}

/**
 * Helper launches invoked via `POST /api/projects/{slug}/agents/{agentId}/launch`
 * ALWAYS stay `auxiliary` even when the task is assigned to a project agent.
 */
export async function acceptInteractiveHelperAgentTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    { ...interactiveTaskLaunchAuthority(principal), helperAuxiliary: true },
    request,
    requestKey,
  );
}

/** A real session decision can select a database-owned Flow-driving facade without becoming automation. */
export async function acceptInteractiveSourceTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  assertTaskLaunchServerSource(source);
  if (
    source.snapshot.kind !== "agent_trigger" ||
    source.snapshot.taskId !== request.taskId
  ) {
    throw launchRefusal("launch_source_authority_required", "PRECONDITION");
  }
  const authority = interactiveTaskLaunchAuthority(principal);

  return acceptTaskLaunch(
    db,
    { ...authority, serverSource: source },
    request,
    requestKey,
  );
}

/** A task agent retry is a fresh session decision; the failed run supplies provenance, never a permanent grant. */
export async function acceptInteractiveAgentTaskRetry(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  assertTaskLaunchServerSource(source);
  if (
    source.snapshot.kind !== "agent_retry" ||
    source.snapshot.taskId !== request.taskId
  ) {
    throw launchRefusal("launch_source_authority_required", "PRECONDITION");
  }
  const authority = interactiveTaskLaunchAuthority(principal);

  return acceptTaskLaunch(
    db,
    {
      ...authority,
      serverSource: source,
      operation: "retry",
      launchSource: "retry",
    },
    request,
    requestKey,
  );
}

/** Explicit session relaunch has its own lane; normal clicks and bearer callers cannot select it. */
export async function acceptConcurrentInteractiveTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  const authority = interactiveTaskLaunchAuthority(principal);

  return acceptTaskLaunch(
    db,
    { ...authority, reservationLane: "concurrent" },
    request,
    requestKey,
  );
}

export async function acceptTokenTaskLaunch(
  db: Db,
  principal: TokenTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
  audit?: TaskLaunchAuditContext,
): Promise<TaskLaunchReceipt> {
  assertTokenTaskLaunchPrincipal(principal);
  log.debug(
    { tokenId: principal.origin.tokenId },
    "task-launch-token-authenticating",
  );
  try {
    await assertTaskLaunchTokenAuthentication(db, principal);
  } catch (error) {
    if (isMaisterError(error)) {
      log.warn(
        {
          tokenId: principal.origin.tokenId,
          code: error.code,
          reason: error.details?.reason,
        },
        "task-launch-token-authentication-refused",
      );
    } else {
      log.error(
        { tokenId: principal.origin.tokenId, ...queryErrorDiagnostics(error) },
        "task-launch-token-authentication-failed",
      );
    }
    throw error;
  }

  return acceptTaskLaunch(
    db,
    tokenTaskLaunchAuthority(principal, audit),
    request,
    requestKey,
  );
}

/** Scheduler-owned root admission. An existing manual intent never arms this operation. */
export async function acceptAutomaticTaskLaunch(
  db: Db,
  request: TaskLaunchRequest,
  requestKey: string,
  schedulerClaim?: C2ClaimGuard,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    { ...schedulerTaskLaunchAuthority(), schedulerClaim },
    request,
    requestKey,
  );
}
