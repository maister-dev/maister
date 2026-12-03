import type { Db } from "../db";
import type { ExecutionHostRead } from "../../../../runtime/execution-host-reads";

import { and, eq, gt, isNull } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({ name: "execution-host-read-authority" });

function unavailable(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

export async function assertExecutionHostReadOwner(
  db: Db,
  hostId: string,
  request: ExecutionHostRead,
): Promise<void> {
  if (request.operation === "listSessionsForRun") {
    const [runId] = request.arguments;
    const [owner] = await db
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.executionHostId, hostId),
          eq(executionAssignments.runId, runId),
        ),
      )
      .limit(1);

    if (!owner)
      throw unavailable(
        "execution_host_run_not_owned",
        "This host has no assignment for the Run",
      );

    return;
  }
  if (
    request.operation === "getWorkspaceStatus" ||
    request.operation === "getWorkspaceDiff" ||
    request.operation === "getWorkspaceLog"
  ) {
    const handle = request.arguments[0];
    const generation =
      request.operation === "getWorkspaceStatus"
        ? request.arguments[1]
        : request.arguments[1].generation;
    const [owner] = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.executionHostId, hostId),
          eq(workspaces.executionWorkspaceId, handle),
          eq(workspaces.workspaceGeneration, generation),
          eq(workspaces.ownershipKind, "host_owned"),
          isNull(workspaces.removedAt),
        ),
      )
      .limit(1);

    if (!owner)
      throw unavailable(
        "execution_host_workspace_not_owned",
        "The host does not retain this workspace generation",
      );

    return;
  }
  if (request.operation === "streamRuntimeEvents")
    throw unavailable(
      "execution_host_event_lane_required",
      "Runtime event pages require the live delivery owner",
    );
  if (
    request.operation !== "getCommandReceipt" &&
    request.operation !== "getWorkspaceCommandReceipt"
  )
    return;
  const [owner] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.id, request.arguments[0]),
        eq(executionCommands.executionHostId, hostId),
        gt(executionCommands.attempts, 0),
      ),
    );

  if (!owner) {
    log.debug(
      { hostId, operation: request.operation },
      "execution host command receipt refused",
    );
    throw unavailable(
      "execution_host_command_not_owned",
      "The requested command has no delivery attempt on this execution host",
    );
  }
}
