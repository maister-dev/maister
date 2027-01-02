import "server-only";

import type { ExecutionAssignment, ExecutionCommand } from "@/lib/db/schema";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { Db } from "./db";
import type { OfflineAdmission } from "./session-isolation-intent";
import type { SessionCreateOwner } from "./create-owner-contract";

import { and, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { buildAuthorizedPrompt } from "@/lib/agent-conversations/prompt-authority";
import { requireConversationReadiness } from "@/lib/agent-conversations/profile";
import { executionCommands, workspaces } from "@/lib/db/schema";

import { canonicalCommandJson } from "../../../runtime/command-json";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { deterministicRuntimeObjectId } from "../../../runtime/runtime-object-identity";

import {
  conversationWorkspacePayload,
  requireConversationHostIsolation,
} from "./conversation-host-isolation";
import { lockCreateOwner } from "./create-intent";
import { lockCurrentSessionAssignment } from "./session-binding";
import { assertOfflineCreateOwner } from "./session-isolation-intent";
import { isolationCreateUnavailable } from "./session-isolation-predecessor";
import { asAssignmentId } from "./types";

/** Preparing an empty handle cannot spend execution capacity or authorize project data. */
export async function assertConversationWorkspaceEffect(
  db: Db,
  command: ExecutionCommand,
): Promise<void> {
  const { runId, executionHostId, assignmentEpoch, executionAssignmentId } =
    command;
  const prepare = conversationWorkspacePayload(runId);
  const manifestDigest = workspaceEvidenceDigest({
    version: 1,
    workspaceInputDigest: prepare.inputDigest,
    files: [],
  });
  const objectId = deterministicRuntimeObjectId({
    runId,
    sourceKey: `workspace-input:${assignmentEpoch}:manifest`,
    sha256: manifestDigest,
  });
  const expected =
    command.kind === "workspace.prepare"
      ? prepare
      : {
          generation: 1,
          manifestDigest,
          objects: [{ objectId, sha256: manifestDigest }],
        };

  if (canonicalCommandJson(command.payload) !== canonicalCommandJson(expected))
    isolationCreateUnavailable();
  await db.transaction(async (tx) => {
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId,
      assignmentId: executionAssignmentId,
    });

    if (
      !assignment ||
      assignment.epoch !== 1 ||
      assignment.epoch !== assignmentEpoch ||
      assignment.executionHostId !== executionHostId ||
      assignment.addressedStopRequestedAt
    )
      isolationCreateUnavailable();
    const current = await buildAuthorizedPrompt(tx, runId);

    if (current.status !== "Pending" || current.disposition !== "queued")
      isolationCreateUnavailable();
    await requireConversationHostIsolation(
      tx,
      executionHostId,
      current.profile.resolution.isolationDecision,
    );
  });
}

/** Require the actual prepare and empty materialization receipts of this assignment. */
async function readConversationWorkspace(
  db: Db,
  assignment: ExecutionAssignment,
) {
  const handle = assignment.executionWorkspaceId;

  if (!handle || assignment.addressedStopRequestedAt)
    isolationCreateUnavailable();
  const { inputDigest } = conversationWorkspacePayload(assignment.runId);
  const manifestDigest = workspaceEvidenceDigest({
    version: 1,
    workspaceInputDigest: inputDigest,
    files: [],
  });
  const prepare = alias(executionCommands, "conversation_prepare");
  const materialize = alias(executionCommands, "conversation_materialize");
  const proof = (command: typeof prepare | typeof materialize) =>
    and(
      eq(command.runId, assignment.runId),
      eq(command.executionHostId, assignment.executionHostId),
      eq(command.executionAssignmentId, assignment.id),
      eq(command.assignmentEpoch, assignment.epoch),
      eq(command.state, "succeeded"),
      sql`${command.result}->>'cleanupOnly' IS NULL`,
    );
  const [workspace] = await db
    .select({ generation: workspaces.workspaceGeneration })
    .from(workspaces)
    .innerJoin(
      prepare,
      and(
        proof(prepare),
        eq(prepare.kind, "workspace.prepare"),
        eq(prepare.targetSessionId, workspaces.id),
        sql`${prepare.payload}->>'mode'='emptyDirectory'
        AND ${prepare.payload}->>'inputDigest'=${inputDigest}
        AND ${prepare.result}#>>'{workspace,mode}'='emptyDirectory'
        AND ${prepare.result}#>>'{workspace,handle}'=${handle}
        AND ${prepare.result}#>>'{workspace,generation}'=${workspaces.workspaceGeneration}::text`,
      ),
    )
    .innerJoin(
      materialize,
      and(
        proof(materialize),
        eq(materialize.kind, "workspace.materialize"),
        eq(materialize.targetSessionId, handle),
        sql`${materialize.payload}->>'manifestDigest'=${manifestDigest}
        AND ${materialize.result}->>'manifestDigest'=${manifestDigest}
        AND ${materialize.result}->>'generation'=${workspaces.workspaceGeneration}::text
        AND ${materialize.result}->>'inputGeneration'=${workspaces.workspaceMaterializationGeneration}::text`,
      ),
    )
    .where(
      and(
        eq(workspaces.runId, assignment.runId),
        eq(workspaces.executionHostId, assignment.executionHostId),
        eq(workspaces.preparationAssignmentId, assignment.id),
        eq(workspaces.workspaceInputDigest, inputDigest),
        eq(workspaces.executionWorkspaceId, handle),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
        isNull(workspaces.rootWorkspaceId),
      ),
    );

  if (!workspace?.generation) isolationCreateUnavailable();

  return { id: handle, generation: workspace.generation };
}

/** This purpose never inherits the task predecessor, workspace, MCP grants or credentials. */
export async function readConversationAdmission(
  db: Db,
  assignment: ExecutionAssignment,
  conversationId: string,
  slot: StoredIsolationDecision,
  options?: Readonly<{
    mode?: "create" | "follow_up";
    owner?: SessionCreateOwner;
  }>,
): Promise<OfflineAdmission> {
  const turnRunId = assignment.runId;
  const source = {
    kind: "project_agent_conversation",
    conversationId,
    turnRunId,
  } as const;

  if (options?.owner) assertOfflineCreateOwner(source, options.owner);
  else if (options?.mode !== "follow_up") isolationCreateUnavailable();
  const owner = {
    variant: source.kind,
    conversationId,
    turnRunId,
    promptOrdinal: 0,
  } as const;
  const { host, evidence } = await requireConversationHostIsolation(
    db,
    assignment.executionHostId,
    slot,
  );
  const workspace = await readConversationWorkspace(db, assignment);
  const profile = await db.transaction(async (tx) => {
    if (
      !(await lockCreateOwner(
        tx,
        { runId: turnRunId, assignmentId: assignment.id, owner },
        "create",
      ))
    )
      isolationCreateUnavailable();
    const current = await buildAuthorizedPrompt(tx, turnRunId);

    if (
      current.conversationId !== conversationId ||
      current.status !== "Running" ||
      current.disposition !== "running"
    )
      isolationCreateUnavailable();

    return current.profile;
  });
  const ready = await requireConversationReadiness(db, profile);

  if (
    ready.hostId !== host.id ||
    ready.hostKey !== host.hostKey ||
    canonicalCommandJson(ready.resolution.isolationDecision) !==
      canonicalCommandJson(slot)
  )
    isolationCreateUnavailable();

  return {
    source,
    slot,
    runner: ready.resolution.runnerSnapshot,
    authorityDigest: ready.authorityDigest,
    allowedEgress: {
      destinationIds: ready.resolution.isolationDecision.policy.destinationIds,
    },
    fence: {
      runId: turnRunId,
      assignmentId: asAssignmentId(assignment.id),
      assignmentEpoch: assignment.epoch,
      hostKey: host.hostKey,
    },
    target: {
      hostKey: host.hostKey,
      storeId: evidence.capability.storeId,
      bootId: evidence.capability.bootId,
      capabilityDigest: evidence.digest,
      workspace,
    },
  };
}
