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

type FollowUpKind =
  | "session.prompt"
  | "session.input"
  | "session.steer"
  | "session.checkpoint";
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
    kind === "session.steer" ||
    kind === "session.checkpoint"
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

type ResolvedFollowUpBinding = Readonly<{
  wire: IsolationBinding;
  target: IsolationTarget | null;
  teardownOrIdempotent: boolean;
}>;

async function readBinding(
  db: Db,
  target: FollowUpTarget,
  options?: Readonly<{ checkpoint?: boolean }>,
): Promise<ResolvedFollowUpBinding | null> {
  const { isolation } = await readRetainedIsolationDemand(db, target.runId);

  if (!requiresIsolation(isolation)) return null;
  if (!isolation || !target.sessionId) return refused();

  if (options?.checkpoint) {
    const [owner] = await db
      .select({
        sessionName: runSessions.sessionName,
        sessionBootId: runSessionIncarnations.hostBootId,
        origin: runSessionIncarnations.origin,
        incarnationState: runSessionIncarnations.state,
        incarnationAssignmentId: runSessionIncarnations.executionAssignmentId,
        incarnationEpoch: runSessionIncarnations.assignmentEpoch,
        assignmentState: executionAssignments.state,
        addressedStopRequestedAt: executionAssignments.addressedStopRequestedAt,
        runAssignmentId: runs.executionAssignmentId,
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
        runs,
        eq(runs.id, runSessionIncarnations.runId),
      )
      .innerJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, target.assignmentId),
          eq(executionAssignments.runId, target.runId),
          eq(executionAssignments.epoch, target.assignmentEpoch),
          eq(executionAssignments.executionHostId, target.hostId),
        ),
      )
      .innerJoin(
        executionHosts,
        and(
          eq(executionHosts.id, target.hostId),
          eq(executionHosts.hostKey, target.hostKey),
        ),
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
          eq(runSessionIncarnations.executionHostId, target.hostId),
          eq(runSessionIncarnations.hostSessionId, target.sessionId),
        ),
      )
      .limit(1);

    if (!owner) return refused();
    const slot = isolation.slots.find(
      (decision) => decision.slot === owner.sessionName,
    );
    const { binding } = owner;

    if (slot?.required === false && binding === null) return null;
    if (
      owner.incarnationEpoch === null ||
      owner.incarnationEpoch > target.assignmentEpoch ||
      (owner.incarnationAssignmentId !== target.assignmentId &&
        owner.incarnationEpoch === target.assignmentEpoch)
    )
      return refused();

    const intent = binding?.isolationIntent;
    const expiresAt = Date.parse(intent?.expiresAt ?? "");
    const isHigherEpoch = owner.incarnationEpoch < target.assignmentEpoch;
    const isAlreadyNonLive = !(
      ADMISSIBLE_PROMPT_INCARNATION_STATES as readonly string[]
    ).includes(owner.incarnationState);
    const isRetainedTeardown =
      owner.addressedStopRequestedAt !== null ||
      owner.assignmentState === "released" ||
      (binding !== null &&
        (binding.stopRequestedAt !== null ||
          binding.state === "retiring" ||
          binding.state === "retired" ||
          (binding.state === "applied" &&
            (!Number.isFinite(expiresAt) || expiresAt <= Date.now()))));

    if (isHigherEpoch || isAlreadyNonLive || isRetainedTeardown) {
      if (
        !slot?.required ||
        owner.origin !== "native" ||
        owner.hostKind !== "local_direct"
      )
        return refused();
      if (!binding) return isHigherEpoch || isAlreadyNonLive ? null : refused();
      if (
        binding.ownerKind !== "acp_session" ||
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

      if (!answer.success) {
        return isHigherEpoch ||
          isAlreadyNonLive ||
          owner.addressedStopRequestedAt !== null ||
          owner.assignmentState === "released"
          ? null
          : refused();
      }

      return {
        wire: answer.data,
        target: intent?.target ?? null,
        teardownOrIdempotent: true,
      };
    }

    if (
      owner.assignmentState !== "active" ||
      owner.addressedStopRequestedAt !== null ||
      owner.runAssignmentId !== target.assignmentId ||
      owner.incarnationAssignmentId !== target.assignmentId ||
      owner.incarnationEpoch !== target.assignmentEpoch ||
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

    return {
      wire: answer.data,
      target: intent.target,
      teardownOrIdempotent: false,
    };
  }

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

  return {
    wire: answer.data,
    target: intent.target,
    teardownOrIdempotent: false,
  };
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

function isCheckpointPayload(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    Object.keys(payload).length === 0
  );
}

export async function bindFollowUpPayload<T>(
  db: Db,
  target: FollowUpTarget,
  payload: T,
  options?: Readonly<{ checkpoint?: boolean }>,
): Promise<T> {
  if (hasIsolationBinding(payload)) return refused();
  const current = await readBinding(db, target, {
    checkpoint: options?.checkpoint ?? isCheckpointPayload(payload),
  });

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

const FOLLOW_UP_DIGEST_RE = /^[a-f0-9]{64}$/u;

/** Return a stored follow-up command payload without its internal isolation digest,
 * or `null` if a malformed `isolationRequestDigest` is present. */
export function storedFollowUpPayload(
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!payload) return {};
  const { isolationRequestDigest, ...rest } = payload;

  if (
    isolationRequestDigest !== undefined &&
    (typeof isolationRequestDigest !== "string" ||
      !FOLLOW_UP_DIGEST_RE.test(isolationRequestDigest))
  )
    return null;

  return rest;
}

/** Canonical identity comparison between a stored follow-up command payload
 * (which may include `isolationRequestDigest` for protected sessions) and the
 * expected un-bound payload. */
export function matchesStoredFollowUpPayload(
  stored: Record<string, unknown> | null | undefined,
  expected: Record<string, unknown>,
): boolean {
  const clean = storedFollowUpPayload(stored);

  return (
    clean !== null &&
    canonicalCommandJson(clean) === canonicalCommandJson(expected)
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
  const admission = await readOfflineAdmission(db, assignment, {
    mode: "follow_up",
  }).catch(refused);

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
  const checkpoint = command.kind === "session.checkpoint";
  // Read assignment, incarnation and expiry after any filesystem work.
  const current = await readBinding(
    db,
    {
      runId: command.runId,
      assignmentId: command.executionAssignmentId,
      assignmentEpoch: command.assignmentEpoch,
      hostId: command.executionHostId,
      hostKey: envelope.fence.hostKey,
      sessionId: command.targetSessionId,
    },
    { checkpoint },
  );

  if (current) {
    if (current.teardownOrIdempotent) {
      if (
        supplied &&
        canonicalCommandJson(supplied.data) !==
          canonicalCommandJson(current.wire)
      )
        return refused();
      return;
    }
    const live = supplied ? await readLiveTarget(db, command) : null;

    if (
      !supplied ||
      !live ||
      !current.target ||
      canonicalCommandJson(supplied.data) !==
        canonicalCommandJson(current.wire) ||
      canonicalCommandJson(live) !== canonicalCommandJson(current.target)
    )
      return refused();
  } else if (supplied) {
    return refused();
  }
}
