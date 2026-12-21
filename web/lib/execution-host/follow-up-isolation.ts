import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "./db";
import type { CommandEnvelope, CommandKind } from "./types";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  IsolationBindingSchema,
  type IsolationBinding,
  type IsolationTarget,
} from "../../../runtime/execution-isolation";
import { canonicalCommandJson } from "../../../runtime/command-json";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import {
  readRetainedIsolationDemand,
  requiresIsolation,
} from "./operation-demand";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "./session-binding";
import { readOfflineAdmission } from "./session-isolation";

import {
  executionAssignments,
  executionHosts,
  executionIsolationBindings,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type FollowUpKind = "session.prompt" | "session.input" | "session.steer";
type FollowUpTarget = Readonly<{
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  hostId: string;
  hostKey: string;
  sessionId: string | null;
}>;

export function isFollowUpKind(kind: CommandKind): kind is FollowUpKind {
  return (
    kind === "session.prompt" ||
    kind === "session.input" ||
    kind === "session.steer"
  );
}

function refused(cause?: unknown): never {
  throw new MaisterError(
    "PRECONDITION",
    "The session has no matching applied isolation binding",
    {
      details: { reason: "isolation_unavailable", transport: "not_sent" },
      ...(cause instanceof Error ? { cause } : {}),
    },
  );
}

async function readBinding(
  db: Db,
  target: FollowUpTarget,
): Promise<Readonly<{
  wire: IsolationBinding;
  target: IsolationTarget;
}> | null> {
  const { isolation } = await readRetainedIsolationDemand(db, target.runId);

  if (!requiresIsolation(isolation)) return null;
  if (!isolation || !target.sessionId) return refused();

  const [owner] = await db
    .select({
      sessionName: runSessions.sessionName,
      sessionBootId: runSessionIncarnations.hostBootId,
      origin: runSessionIncarnations.origin,
      hostKind: executionHosts.kind,
      binding: executionIsolationBindings,
      currentTarget: sql<boolean>`public.isolation_target_is_current(${executionIsolationBindings})`,
    })
    .from(runSessionIncarnations)
    .innerJoin(
      runSessions,
      eq(runSessions.id, runSessionIncarnations.runSessionId),
    )
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runSessionIncarnations.executionAssignmentId),
    )
    .innerJoin(runs, eq(runs.executionAssignmentId, executionAssignments.id))
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .leftJoin(
      executionIsolationBindings,
      eq(executionIsolationBindings.incarnationId, runSessionIncarnations.id),
    )
    .where(
      and(
        eq(runs.id, target.runId),
        eq(runSessionIncarnations.runId, target.runId),
        eq(runSessions.runId, target.runId),
        eq(executionAssignments.id, target.assignmentId),
        eq(executionAssignments.epoch, target.assignmentEpoch),
        eq(executionAssignments.state, "active"),
        isNull(executionAssignments.addressedStopRequestedAt),
        eq(executionHosts.id, target.hostId),
        eq(executionHosts.hostKey, target.hostKey),
        eq(runSessions.executionAssignmentId, target.assignmentId),
        eq(runSessions.hostSessionId, target.sessionId),
        eq(runSessionIncarnations.executionHostId, target.hostId),
        eq(runSessionIncarnations.assignmentEpoch, target.assignmentEpoch),
        eq(runSessionIncarnations.hostSessionId, target.sessionId),
        inArray(
          runSessionIncarnations.state,
          ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ),
      ),
    )
    .limit(1);

  if (!owner) return refused();
  const slot = isolation.slots.find(
    (decision) => decision.slot === owner.sessionName,
  );
  const { binding } = owner;

  if (slot?.required === false && binding === null) return null;
  const intent = binding?.isolationIntent;
  const expiresAt = Date.parse(intent?.expiresAt ?? "");

  // Protected activation is direct-only. Demand, the original applied
  // incarnation, and the live assignment and workspace must all agree.
  if (
    !slot?.required ||
    !binding ||
    !owner.currentTarget ||
    owner.origin !== "native" ||
    owner.hostKind !== "local_direct" ||
    binding.ownerKind !== "acp_session" ||
    binding.state !== "applied" ||
    binding.stopRequestedAt !== null ||
    !binding.appliedAt ||
    !binding.appliedDigest ||
    !binding.commandId ||
    !intent ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() ||
    binding.hostBootId !== owner.sessionBootId ||
    binding.policyDigest !== slot.policyDigest ||
    binding.authorityDigest !== slot.sourceRevisions.authorityDigest
  )
    return refused();

  const answer = IsolationBindingSchema.safeParse({
    version: 1,
    createCommandId: binding.commandId,
    executionId: binding.executionId,
    policyDigest: binding.policyDigest,
  });

  if (!answer.success) return refused();

  return { wire: answer.data, target: intent.target };
}

function hasIsolationBinding(
  payload: unknown,
): payload is { isolationBinding: unknown } {
  return (
    !!payload &&
    typeof payload === "object" &&
    Object.hasOwn(payload, "isolationBinding")
  );
}

export async function bindFollowUpPayload<T>(
  db: Db,
  target: FollowUpTarget,
  payload: T,
): Promise<T> {
  if (hasIsolationBinding(payload)) return refused();
  const current = await readBinding(db, target);

  return current ? { ...payload, isolationBinding: current.wire } : payload;
}

export function followUpRequestDigest(
  envelope: CommandEnvelope<unknown>,
  hostSessionId: string | null,
): string | undefined {
  if (!hasIsolationBinding(envelope.payload)) return undefined;
  const { command, fence, payload } = envelope;

  // Match the host's receipt digest. JSON wire normalization also makes an
  // omitted optional input equivalent to the same undefined property.
  return workspaceEvidenceDigest(
    JSON.parse(
      JSON.stringify({
        requestVersion: 2,
        command,
        fence,
        target: { hostSessionId },
        payload,
      }),
    ),
  );
}

export function assertFollowUpRequestDigest(
  command: ExecutionCommand,
  envelope: CommandEnvelope<unknown>,
): void {
  if (command.kind === "session.prompt") return; // The private v2 snapshot verifies the complete prompt.
  if (
    command.payload.isolationRequestDigest !==
    followUpRequestDigest(envelope, command.targetSessionId)
  )
    return refused();
}

/** Reopen package bytes only at delivery, outside the issue and reattachment transactions. */
async function readLiveTarget(
  db: Db,
  command: ExecutionCommand,
): Promise<IsolationTarget> {
  const [assignment] = await db
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, command.executionAssignmentId),
        eq(executionAssignments.runId, command.runId),
        eq(executionAssignments.executionHostId, command.executionHostId),
        eq(executionAssignments.epoch, command.assignmentEpoch),
      ),
    );

  if (!assignment) return refused();
  const admission = await readOfflineAdmission(db, assignment).catch(refused);

  return admission?.target ?? refused();
}

/** Recheck after claiming each delivery. Retries never obtain a replacement binding. */
export async function assertFollowUpIsolation(
  db: Db,
  command: ExecutionCommand,
  envelope: CommandEnvelope<unknown>,
): Promise<void> {
  if (!isFollowUpKind(command.kind)) return;
  const supplied = hasIsolationBinding(envelope.payload)
    ? IsolationBindingSchema.safeParse(envelope.payload.isolationBinding)
    : null;

  if (supplied && !supplied.success) return refused();
  assertFollowUpRequestDigest(command, envelope);
  const live = supplied ? await readLiveTarget(db, command) : null;
  // Read assignment, incarnation and expiry after any filesystem work.
  const current = await readBinding(db, {
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
    hostId: command.executionHostId,
    hostKey: envelope.fence.hostKey,
    sessionId: command.targetSessionId,
  });

  if (current) {
    if (
      !supplied ||
      !live ||
      canonicalCommandJson(supplied.data) !==
        canonicalCommandJson(current.wire) ||
      canonicalCommandJson(live) !== canonicalCommandJson(current.target)
    )
      return refused();
  } else if (supplied) {
    return refused();
  }
}
