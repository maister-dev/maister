import type { Db } from "../db";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../runtime/execution-host-reads";

import { and, eq, gt, isNull } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readScopedSessionInventory } from "@/lib/supervisor-client";
import {
  WorkspaceEvidenceObjectSchema,
  WorkspaceRevisionObservationSchema,
  WorkspaceSourceRefPageSchema,
  WorkspaceStatusSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import { parseExecutionHostCapabilities } from "../../../../runtime/structured-ask-capability";
import { requireAppliedProjectBinding } from "../project-binding-delivery";

const log = pino({ name: "execution-host-read-authority" });

function unavailable(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

export function assertReceiptReplyIdentity(
  commandId: string,
  result: ExecutionHostReadResult,
): void {
  if (result.status !== 200) return;
  const body = result.body;

  if (
    !body ||
    typeof body !== "object" ||
    !("commandId" in body) ||
    body.commandId !== commandId
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The execution host receipt does not match the requested command",
    );
}

export async function assertExecutionHostReadOwner(
  db: Db,
  hostId: string,
  request: ExecutionHostRead,
): Promise<void> {
  if (
    request.operation === "resolveWorkspaceRevision" ||
    request.operation === "listWorkspaceSourceRefs" ||
    request.operation === "probeProjectFacade"
  ) {
    await requireAppliedProjectBinding(db, hostId, request.arguments[0]);
    return;
  }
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

export async function validateExecutionHostReadResult(
  db: Db,
  hostId: string,
  request: ExecutionHostRead,
  result: ExecutionHostReadResult,
): Promise<void> {
  if (request.operation === "capabilities" && result.status === 200) {
    const parsed = parseExecutionHostCapabilities(result.body);

    if (!parsed.ok) {
      log.warn(
        { hostId, reason: parsed.reason },
        "outbound execution host capabilities rejected",
      );
      throw new MaisterError(
        "ACP_PROTOCOL",
        "The execution host returned invalid capability evidence",
        { details: { reason: parsed.reason } },
      );
    }
    return;
  }
  if (request.operation === "resolveWorkspaceRevision" && result.status === 200) {
    const [id, ref, pin] = request.arguments;
    const parsed = WorkspaceRevisionObservationSchema.safeParse(result.body);
    if (
      !parsed.success ||
      parsed.data.repositoryId !== id ||
      parsed.data.ref !== ref ||
      (pin === undefined
        ? parsed.data.pinnedCommit !== undefined
        : !parsed.data.pinnedCommit?.startsWith(pin.toLowerCase()))
    )
      throw new MaisterError("ACP_PROTOCOL", "The execution host returned a different repository revision");
    await requireAppliedProjectBinding(db, hostId, id);
  }
  if (request.operation === "listWorkspaceSourceRefs" && result.status === 200) {
    if (!WorkspaceSourceRefPageSchema.safeParse(result.body).success)
      throw new MaisterError("ACP_PROTOCOL", "The execution host returned an invalid repository branch page");
    await requireAppliedProjectBinding(db, hostId, request.arguments[0]);
  }
  if (request.operation === "probeProjectFacade")
    await requireAppliedProjectBinding(db, hostId, request.arguments[0]);
  if (
    request.operation === "getCommandReceipt" ||
    request.operation === "getWorkspaceCommandReceipt"
  )
    assertReceiptReplyIdentity(request.arguments[0], result);
  if (request.operation === "listSessionsForRun" && result.status === 200) {
    const body = result.body;

    if (
      !body ||
      typeof body !== "object" ||
      !("version" in body) ||
      !("records" in body)
    )
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The supervisor did not attest scoped process inventory",
        {
          details: {
            reason: "session_inventory_unproven",
            runId: request.arguments[0],
          },
        },
      );
    readScopedSessionInventory(
      request.arguments[0],
      body.version,
      body.records,
    );
    await assertExecutionHostReadOwner(db, hostId, request);
  }
  if (request.operation === "getWorkspaceStatus" && result.status === 200) {
    const status = WorkspaceStatusSchema.safeParse(result.body);
    const [handle, generation] = request.arguments;

    if (
      !status.success ||
      status.data.workspace.handle !== handle ||
      status.data.workspace.generation !== generation
    )
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Workspace status identifies a different retained workspace",
      );
    await assertExecutionHostReadOwner(db, hostId, request);
  }
  if (
    (request.operation === "getWorkspaceDiff" ||
      request.operation === "getWorkspaceLog") &&
    result.status === 200
  ) {
    const object = WorkspaceEvidenceObjectSchema.safeParse(result.body);

    if (
      !object.success ||
      object.data.generation !== request.arguments[1].generation ||
      (request.operation === "getWorkspaceLog" &&
        request.arguments[1].base !== undefined &&
        (object.data.baseCommit !== request.arguments[1].base ||
          object.data.headCommit !== request.arguments[1].head))
    )
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Workspace evidence identifies a different retained workspace generation",
      );
    await assertExecutionHostReadOwner(db, hostId, request);
  }
}
