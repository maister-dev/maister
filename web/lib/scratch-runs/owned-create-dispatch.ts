import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type { StoredScratchAttachment } from "@/lib/scratch-runs/types";

import { randomUUID } from "node:crypto";

import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import { ADAPTER_IDS, type AdapterId } from "@/lib/acp-runners/adapter-support";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { getDb } from "@/lib/db/client";
import {
  executionAssignments,
  projects,
  runs,
  runSessions,
  scratchAttachments,
  scratchRuns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { publishCapabilityBundleContent } from "@/lib/execution-host/capability-profile";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import { gateAndOverlayMcpServers } from "@/lib/mcp/materialization-gate";
import { productScratchFacade } from "@/lib/product-workspace/scratch-publication-capability";
import { scratchPromptContentBlocks } from "@/lib/scratch-runs/attachments";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  dispatchOwnedScratchCreatePrompt,
  scratchCreateClaim,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import { normalizeScratchPrompt } from "@/lib/scratch-runs/events";
import { issueScratchKnowledgeFacade } from "@/lib/scratch-runs/knowledge-credential";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import {
  parseScratchPreCreateIntent,
  SCRATCH_PRE_CREATE_LEASE_MS,
} from "@/lib/scratch-runs/launch-commit";
import { scratchQuestionFacade } from "@/lib/scratch-runs/question-facade";

const log = pino({
  name: "scratch-owned-create-dispatch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type OwnedScratchCreateDispatchResult =
  | { outcome: "dispatched"; sessionId: string; prompted: boolean }
  | { outcome: "skipped"; reason: string }
  | { outcome: "pending"; reason: string }
  | { outcome: "blocked"; reason: string };

async function blockPreCreateRun(args: {
  db: Db;
  runId: string;
  assignmentId: string;
  leaseToken?: string;
  fenceMode: "claimed_for_create" | "create_failed";
  err: unknown;
  terminal?: "crashed" | "failed";
}): Promise<boolean> {
  const { markScratchCrashed } = await import("@/lib/scratch-runs/service");
  const { applied } = await markScratchCrashed({
    db: args.db as never,
    runId: args.runId,
    expectedAssignmentId: args.assignmentId,
    err: args.err,
    terminal: args.terminal ?? "failed",
    preCreateFence: {
      mode: args.fenceMode,
      leaseToken: args.leaseToken,
    },
  });
  return applied;
}

/**
 * Dedicated post-promotion Scratch session-create & initial-prompt owner.
 * Dispatched exclusively by scheduler C1 (`isScratchCreate`) or expired-claim
 * recovery — never via `runFlow`.
 */
export async function dispatchOwnedScratchCreate(
  runId: string,
  opts: {
    db?: Db;
    leaseToken?: string;
    executionHosts?: ReturnType<typeof createExecutionHosts>;
  } = {},
): Promise<OwnedScratchCreateDispatchResult> {
  const db = opts.db ?? (getDb() as unknown as Db);
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });

  const [row] = await db
    .select({
      run: runs,
      scratch: scratchRuns,
      project: projects,
      session: runSessions,
      assignment: executionAssignments,
    })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .innerJoin(
      runSessions,
      and(
        eq(runSessions.runId, runs.id),
        eq(runSessions.sessionName, "default"),
      ),
    )
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(eq(runs.id, runId))
    .limit(1);

  if (!row) {
    return { outcome: "skipped", reason: "run_not_found" };
  }
  if (row.run.runKind !== "scratch" || row.run.status !== "Running") {
    return { outcome: "skipped", reason: "run_not_running" };
  }
  if (row.scratch.preCreateStage !== "claimed_for_create") {
    return {
      outcome: "skipped",
      reason: `stage_${row.scratch.preCreateStage ?? "null"}`,
    };
  }
  if (
    opts.leaseToken !== undefined &&
    row.scratch.preCreateLeaseToken !== opts.leaseToken
  ) {
    return { outcome: "skipped", reason: "lease_mismatch" };
  }
  if (
    row.assignment.state !== "active" ||
    row.assignment.addressedStopRequestedAt !== null
  ) {
    return { outcome: "skipped", reason: "assignment_stopped_or_inactive" };
  }

  const activeLeaseToken = row.scratch.preCreateLeaseToken;

  if (!activeLeaseToken) {
    return { outcome: "skipped", reason: "lease_mismatch" };
  }
  const intent = parseScratchPreCreateIntent(row.scratch.preCreateIntent);
  if (!intent) {
    await blockPreCreateRun({
      db,
      runId,
      assignmentId: row.assignment.id,
      leaseToken: activeLeaseToken,
      fenceMode: "claimed_for_create",
      err: new MaisterError("PRECONDITION", "pre_create_intent_missing", {
        details: { reason: "unsafe_to_retry" },
      }),
      terminal: "failed",
    });
    return { outcome: "blocked", reason: "pre_create_intent_missing" };
  }

  try {
    await assertAddressedWorkspaceSessionAuthority(db, runId);
  } catch (err) {
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    if (
      isMaisterError(err) &&
      (err.code === "UNAUTHORIZED" || err.code === "PRECONDITION")
    ) {
      await blockPreCreateRun({
        db,
        runId,
        assignmentId: row.assignment.id,
        leaseToken: activeLeaseToken,
        fenceMode: "claimed_for_create",
        err,
        terminal: "failed",
      });
      return { outcome: "blocked", reason: "session_authority_refused" };
    }
    throw err;
  }

  const { client, admin } = await hosts.executionFor(runId, {
    assignmentId: row.assignment.id,
  });

  const runnerSnapshot = row.session.runnerSnapshot;
  if (!runnerSnapshot) {
    await blockPreCreateRun({
      db,
      runId,
      assignmentId: row.assignment.id,
      leaseToken: activeLeaseToken,
      fenceMode: "claimed_for_create",
      err: new MaisterError("PRECONDITION", "runner_snapshot_missing", {
        details: { reason: "unsafe_to_retry" },
      }),
      terminal: "failed",
    });
    return { outcome: "blocked", reason: "runner_snapshot_missing" };
  }
  const supportedEntries = intent.addressedCapability.supportedMcps.map(
    (entry) => ({
      kind: "mcp" as const,
      capabilityRefId: entry.capabilityRefId,
      source: entry.source,
    }),
  );
  const adapter: AdapterId | null = (ADAPTER_IDS as readonly string[]).includes(
    runnerSnapshot.adapter,
  )
    ? (runnerSnapshot.adapter as AdapterId)
    : null;
  const gated = await gateAndOverlayMcpServers({
    db: db as never,
    projectId: row.project.id,
    runId,
    supported: supportedEntries,
    mcpServers: intent.addressedCapability.mcpServers,
    execTrust: "trusted",
    adapter,
  });
  if (gated.withheld.length > 0) {
    log.warn(
      {
        runId,
        withheld: gated.withheld.map((w) => `${w.refId}:${w.reason}`),
      },
      "scratch MCP servers withheld (trust/transport) on host-owned create",
    );
  }

  const capabilityBundle = await publishCapabilityBundleContent(
    {
      client,
      runId,
      sourceId: "scratch-session",
      profileLogicalName: "scratch-capability-profile.json",
      instructionsLogicalName: "scratch-capability-instructions.md",
    },
    intent.addressedCapability.capabilityContent,
  );

  // Assemble authorized ambient memory bundle when an initial prompt is present.
  let ambientBlock = "";
  if (intent.hasInitialPrompt && intent.messageId) {
    const { assembleScratchAmbientContext } =
      await import("@/lib/scratch-runs/service");
    const bundle = await assembleScratchAmbientContext({
      db: db as never,
      runId,
      projectId: row.project.id,
      projectSlug: row.project.slug,
      brainContext: row.run.brainContext,
      userId: row.scratch.createdByUserId,
      queryText: intent.rawPrompt,
      scratchMessageId: intent.messageId,
      scratchTurnSeq: 1,
      persistSnapshot: true,
    });
    ambientBlock = bundle?.promptBlock ?? "";
  }

  // Load ordered attachments for the initial turn (Phase 3 metadata + Phase 4 uploads).
  const attachmentRows = await db
    .select()
    .from(scratchAttachments)
    .where(
      intent.messageId
        ? and(
            eq(scratchAttachments.runId, runId),
            eq(scratchAttachments.messageId, intent.messageId),
          )
        : and(
            eq(scratchAttachments.runId, runId),
            isNull(scratchAttachments.messageId),
          ),
    )
    .orderBy(
      sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
      asc(scratchAttachments.createdAt),
      asc(scratchAttachments.id),
    );

  const storedAttachments: StoredScratchAttachment[] = attachmentRows.map(
    (att) => ({
      kind: att.kind,
      label: att.label,
      value: att.value,
      fileName: att.fileName,
      mimeType: att.mimeType,
      byteSize: att.byteSize,
      sha256: att.sha256,
      storagePath: att.storagePath,
      sourceProvenance: att.sourceProvenance,
    }),
  );

  const basePrompt = normalizeScratchPrompt(
    intent.prompt,
    runnerSnapshot.adapter,
    { runId },
  );
  const launchPrompt =
    ambientBlock.length > 0 ? `${basePrompt}\n\n${ambientBlock}` : basePrompt;
  const launchBlocks = scratchPromptContentBlocks(
    launchPrompt,
    storedAttachments,
  );
  const launchPayload = {
    stepId: scratchStepId(),
    prompt: launchPrompt,
    ...(launchBlocks && launchBlocks.length > 0
      ? { contentBlocks: launchBlocks }
      : {}),
  };

  const createOwner: ScratchCreateOwner = {
    variant: "scratch",
    scratchRunId: runId,
    turnId: client.assignment.id,
    promptOrdinal: 0,
  };
  const createContinuation = {
    version: 1 as const,
    kind: "initial" as const,
    sourceMessageId: intent.messageId,
    payload: intent.hasInitialPrompt ? launchPayload : null,
  };

  let session;
  let admitted = false;
  try {
    session = await client.createOwnedSession(
      createOwner,
      async () => {
        const facade = row.scratch.launchKey
          ? await productScratchFacade(db, client)
          : null;
        const questions = await scratchQuestionFacade(
          db,
          client,
          runnerSnapshot,
        );
        const knowledge = await issueScratchKnowledgeFacade(db, client);

        return {
          stepId: scratchStepId(),
          executor: runnerExecutorInput(runnerSnapshot),
          runner: runnerSupervisorInput({ snapshot: runnerSnapshot }),
          capabilityProfileObjectId: capabilityBundle.profileObjectId,
          capabilityInstructionsObjectId:
            capabilityBundle.instructionsObjectId,
          adapterLaunch: mergeRunnerAdapterLaunch(runnerSnapshot, {}),
          ...(intent.addressedCapability.claudePermissions
            ? { claudePermissions: intent.addressedCapability.claudePermissions }
            : {}),
          mcpServers: [
            ...gated.mcpServers,
            ...(facade ? [facade] : []),
            ...(questions ? [questions] : []),
            ...(knowledge ? [knowledge] : []),
          ],
        };
      },
      {
        prepareContinuation: async () => createContinuation,
        // Lookup and issuance can be separated by a slow preparation. Both
        // transactions must still own the claim before resetting the dialog.
        assertCommit: async (tx) => {
          if (admitted) return;
          await assertScratchCreateContinuation(
            tx,
            client,
            createOwner,
            createContinuation,
            activeLeaseToken,
          );
        },
        // Transition pre_create_stage to create_issued strictly AFTER
        // issueCommand has durably committed the session.create command row.
        onAdmitted: async () => {
          if (admitted) return;
          const [released] = await db
            .update(scratchRuns)
            .set({
              preCreateStage: "create_issued",
              preCreateLeaseToken: null,
              preCreateLeaseExpiresAt: null,
              updatedAt: new Date(),
            })
            .where(scratchCreateClaim(runId, activeLeaseToken))
            .returning({ id: scratchRuns.runId });

          if (!released) throw staleSessionBinding(runId, client.assignment.id);
          admitted = true;
        },
      },
    );
  } catch (err) {
    if (
      err instanceof SessionCreatePending ||
      err instanceof ScratchCreateHandoffPending
    ) {
      return { outcome: "pending", reason: "create_handoff_pending" };
    }
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    // A retryable pre-admission outage before `issueCommand` committed leaves
    // `claimed_for_create` intact so lease-expiry recovery can retry cleanly.
    if (
      !admitted &&
      isMaisterError(err) &&
      err.code === "EXECUTOR_UNAVAILABLE"
    ) {
      return { outcome: "pending", reason: "pre_create_retryable" };
    }
    const blocked = await blockPreCreateRun({
      db,
      runId,
      assignmentId: row.assignment.id,
      leaseToken: activeLeaseToken,
      fenceMode: admitted ? "create_failed" : "claimed_for_create",
      err,
      terminal: "crashed",
    });
    if (!blocked && !admitted) {
      return { outcome: "skipped", reason: "lease_mismatch" };
    }
    throw err;
  }

  let completedCreate: Awaited<ReturnType<typeof completeOwnedScratchCreate>>;
  try {
    completedCreate = await completeOwnedScratchCreate(
      db,
      { client, admin },
      createOwner,
      session,
    );
  } catch (err) {
    if (err instanceof ScratchCreateHandoffPending) {
      return { outcome: "pending", reason: "create_handoff_pending" };
    }
    if (isFencedError(err)) {
      return { outcome: "skipped", reason: "fenced" };
    }
    throw err;
  }

  if (!intent.hasInitialPrompt || !completedCreate?.payload) {
    const { wakeQueuedScratchDispatch } =
      await import("@/lib/scratch-runs/service");
    wakeQueuedScratchDispatch(db as never, runId, hosts);
    return {
      outcome: "dispatched",
      sessionId: session.sessionId,
      prompted: false,
    };
  }

  try {
    await dispatchOwnedScratchCreatePrompt(
      db,
      { client, admin },
      createOwner,
      session.sessionId,
      completedCreate,
    );
  } catch (err) {
    const { failScratchMessageTurn } =
      await import("@/lib/scratch-runs/service");
    await failScratchMessageTurn({
      db: db as never,
      runId,
      messageId:
        completedCreate.kind === "initial"
          ? completedCreate.sourceMessageId
          : null,
      hostSessionId: session.sessionId,
      isLocalPackageAssistant: false,
      err,
    });
    throw err;
  }

  return {
    outcome: "dispatched",
    sessionId: session.sessionId,
    prompted: true,
  };
}

/**
 * Reclaim expired `claimed_for_create` leases when a worker crashed after C1
 * claimed the Scratch Run (`Pending` -> `Running`) and before `session.create`
 * committed (`create_issued`). Re-dispatches cleanly under a fresh lease token.
 */
export async function recoverExpiredScratchPreCreateClaims(
  db: Db,
  opts: {
    executionHosts?: ReturnType<typeof createExecutionHosts>;
    runId?: string;
    limit?: number;
    now?: Date;
  } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const nextLeaseExpiry = new Date(now.getTime() + SCRATCH_PRE_CREATE_LEASE_MS);
  const candidates = await db
    .select({
      runId: scratchRuns.runId,
      leaseToken: scratchRuns.preCreateLeaseToken,
      deadlineAt: scratchRuns.preCreateDeadlineAt,
      attempts: scratchRuns.preCreateAttempts,
      assignmentId: runs.executionAssignmentId,
    })
    .from(scratchRuns)
    .innerJoin(runs, eq(runs.id, scratchRuns.runId))
    .where(
      and(
        opts.runId ? eq(scratchRuns.runId, opts.runId) : undefined,
        eq(runs.runKind, "scratch"),
        eq(runs.status, "Running"),
        eq(scratchRuns.preCreateStage, "claimed_for_create"),
        lte(scratchRuns.preCreateLeaseExpiresAt, now),
      ),
    )
    .orderBy(asc(scratchRuns.preCreateLeaseExpiresAt), asc(scratchRuns.runId))
    .limit(opts.limit ?? 8);

  let recovered = 0;
  for (const item of candidates) {
    if (item.deadlineAt && item.deadlineAt.getTime() <= now.getTime()) {
      const blocked = await blockPreCreateRun({
        db,
        runId: item.runId,
        assignmentId: item.assignmentId ?? "",
        leaseToken: item.leaseToken ?? undefined,
        fenceMode: "claimed_for_create",
        err: new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Scratch pre-create deadline exceeded",
          { details: { reason: "pending_recovery" } },
        ),
        terminal: "failed",
      });
      if (blocked) {
        recovered += 1;
      }
      continue;
    }

    const freshToken = randomUUID();
    const claimed = await db.transaction(async (tx) => {
      // Lock `runs` first (canonical `runs -> scratch_runs` lock order) without
      // mutating `runs.resumeStartedAt` unless the lease CAS actually wins.
      const [liveRun] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, item.runId), eq(runs.status, "Running")))
        .for("update");
      if (!liveRun) return null;

      const [updated] = await tx
        .update(scratchRuns)
        .set({
          preCreateLeaseToken: freshToken,
          preCreateLeaseExpiresAt: nextLeaseExpiry,
          preCreateAttempts: item.attempts + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(scratchRuns.runId, item.runId),
            eq(scratchRuns.preCreateStage, "claimed_for_create"),
            item.leaseToken
              ? eq(scratchRuns.preCreateLeaseToken, item.leaseToken)
              : isNull(scratchRuns.preCreateLeaseToken),
            lte(scratchRuns.preCreateLeaseExpiresAt, now),
          ),
        )
        .returning({ runId: scratchRuns.runId });
      if (!updated) {
        return null;
      }

      await tx
        .update(runs)
        .set({ resumeStartedAt: now })
        .where(eq(runs.id, item.runId));

      return updated;
    });
    if (!claimed) continue;

    recovered += 1;
    try {
      await dispatchOwnedScratchCreate(item.runId, {
        db,
        leaseToken: freshToken,
        executionHosts: opts.executionHosts,
      });
    } catch (err) {
      log.warn(
        {
          runId: item.runId,
          code: isMaisterError(err) ? err.code : undefined,
        },
        "expired scratch pre-create recovery attempt failed",
      );
    }
  }
  return recovered;
}
