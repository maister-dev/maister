import {
  requireRunnerProbe,
  validateRunnerReply,
} from "../project-runner-probes";
import { isRepositoryRead } from "../../../../runtime/repository-read";
import { requireRepositoryRead, checkRepositoryReply } from "../repository-read-authority";
import type { Db } from "../db";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../runtime/execution-host-reads";

import { and, eq, gt } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
} from "@/lib/db/schema";
import { probeRequiresIsolation } from "@/lib/acp-runners/isolation-settings";
import { MaisterError } from "@/lib/errors";
import { readScopedSessionInventory } from "@/lib/supervisor-client";
import {
  WorkspaceRevisionObservationSchema,
  WorkspaceSourceRefPageSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import { negotiatedExecutionIsolation } from "../../../../runtime/execution-host-profile";
import { parseExecutionHostCapabilities } from "../../../../runtime/structured-ask-capability";
import { isWorkspaceRead, requireWorkspaceReadOwner, validateWorkspaceRead } from "../workspace-read-authority";
import { requireAppliedProjectBinding } from "../project-binding-delivery";
import { findRetryDisposalCommand } from "./retry-disposal-ledger";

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
  effectiveOperations?: readonly string[],
): Promise<void> {
  if (
    request.operation === "probeProjectEnvRefs" ||
    request.operation === "resolveProjectModels"
  ) {
    await db.transaction((tx) => requireRunnerProbe(tx, hostId, request));
    return;
  }
  if (isRepositoryRead(request)) {
    await db.transaction((tx) => requireRepositoryRead(tx, hostId, request));
    return;
  }
  if (
    request.operation === "resolveWorkspaceRevision" ||
    request.operation === "listWorkspaceSourceRefs" ||
    request.operation === "probeProjectFacade"
  ) {
    const binding = await requireAppliedProjectBinding(db, hostId, request.arguments[0]);
    if (
      request.operation === "probeProjectFacade" &&
      await probeRequiresIsolation({ projectId: binding.projectId, runnerIds: [] }, db)
    )
      throw new MaisterError("PRECONDITION", "Protected project façade probes are not available", {
        details: { reason: "isolation_unavailable" },
      });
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
  if (isWorkspaceRead(request)) {
    await requireWorkspaceReadOwner(db, hostId, request);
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
    .select({ kind: executionCommands.kind, payload: executionCommands.payload })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.id, request.arguments[0]),
        eq(executionCommands.executionHostId, hostId),
        gt(executionCommands.attempts, 0),
      ),
    );

  if (!owner) {
    if (request.operation === "getWorkspaceCommandReceipt") {
      const retryDisposal = await findRetryDisposalCommand(
        db,
        hostId,
        request.arguments[0],
        { requireActiveLease: false },
      );
      if (retryDisposal) return;
    }
    log.debug(
      { hostId, operation: request.operation },
      "execution host command receipt refused",
    );
    throw unavailable(
      "execution_host_command_not_owned",
      "The requested command has no delivery attempt on this execution host",
    );
  }

  if (
    request.operation === "getWorkspaceCommandReceipt" &&
    owner.kind === "workspace.run" &&
    owner.payload.isolationIntent !== undefined &&
    !negotiatedExecutionIsolation(effectiveOperations ?? [])
  )
    throw unavailable(
      "isolation_unavailable",
      "The host did not negotiate protected workspace workload receipts",
    );
}

export async function validateExecutionHostReadResult(
  db: Db,
  hostId: string,
  request: ExecutionHostRead,
  result: ExecutionHostReadResult,
): Promise<void> {
  if (
    request.operation === "probeProjectEnvRefs" ||
    request.operation === "resolveProjectModels"
  ) {
    await db.transaction((tx) => requireRunnerProbe(tx, hostId, request));
    if (result.status === 200) validateRunnerReply(request, result);
    return;
  }
  if (isRepositoryRead(request)) {
    await db.transaction((tx) => requireRepositoryRead(tx, hostId, request));
    if (result.status === 200) checkRepositoryReply(request, result);
    return;
  }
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
  if (isWorkspaceRead(request) && result.status === 200)
    await validateWorkspaceRead(db, hostId, request, result.body);
}
