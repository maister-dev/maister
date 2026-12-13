import "server-only";

import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { CreateSessionPayload } from "@/lib/execution-host/contracts";
import type { LibrarianPromptVariant } from "./prompt-owner";
import type { ComposerMessage } from "./composer";
import type { LibrarianSubject } from "./types";

import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import {
  issueLibrarianTurnToken,
  revokeLibrarianTurnToken,
  scopesForLibrarianTurn,
} from "./authority";
import {
  composeLibrarianContext,
  composeResumePrompt,
  decideSessionMode,
} from "./composer";
import { librarianConfig } from "./config";
import { lockOwnerConversation } from "./conversation";
import {
  inheritLibrarianMemoryReceipts,
  librarianMessageSources,
  recheckLibrarianProjects,
  visibleLibrarianCapture,
  visibleLibrarianTurnSources,
} from "./disclosed-context";
import {
  LIBRARIAN_INSTRUCTIONS_VERSION,
  librarianInstructions,
} from "./instructions";
import { applyLibrarianPark } from "./park";
import { privateAnswerContext, privateQuestionFilesForTurn } from "./questions";
import { admitLibrarianPrompt, librarianPromptOwners } from "./prompt-owner";
import {
  librarianEnforcementProfile,
  librarianFacadeServer,
  librarianSummaryEnforcementProfile,
  materializeLibrarianAdapterSettings,
  materializeLibrarianSummaryAdapterSettings,
} from "./session-profile";
import {
  librarianRunnerIneligibility,
  readLibrarianSettings,
} from "./settings";
import { computeAuthzFingerprint, writeContextSnapshot } from "./snapshot";
import {
  afterLibrarianTurnFinished,
  finishLibrarianTurnInTransaction,
  type LibrarianTurnEnd,
} from "./turn-end";
import { ensureLibrarianWorkspace } from "./workspace";
import {
  isAmbientMemoryEnabledForLibrarian,
  isPurePersonalMemoryDirective,
  prefetchLibrarianWorkspaceBrain,
  retrieveLibrarianContext,
} from "./retrieval";
import { LIBRARIAN_SUMMARY_INSTRUCTIONS } from "./summary";

import { personalMemoryHasGovernedSource } from "@/lib/personal-memory/dependencies";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import {
  assertConversationQuestionMedia,
  prepareConversationQuestionMedia,
} from "@/lib/services/conversation-question-media";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { materializeDialogueAttachmentsToHost } from "@/lib/attachments/dialogue-attachments";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { getDb } from "@/lib/db/client";
import {
  executionCommands,
  librarianContextSnapshots,
  librarianConversations,
  librarianMessages,
  librarianTurns,
  projects,
  runSessions,
  runs,
  users,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host";
import { isMaisterError } from "@/lib/errors";
import {
  formatAmbientPromptBlock,
  type AmbientFact,
  type AmbientMemoryBundle,
  type AmbientScope,
} from "@/lib/brain/ambient-context";
import { canonicalKnowledgeRestrictions } from "@/lib/brain/knowledge-disclosure";
import { knowledgeRestrictionsSchema } from "@/lib/company/types";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import {
  formatMemoryAuthoringContext,
  readInstalledMemoryAuthoringSettings,
  readMemoryAuthoringRevision,
  readMemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";

const log = pino({
  name: "librarian.runtime",
  level: process.env.LOG_LEVEL ?? "info",
});

export const LIBRARIAN_STEP_ID = "librarian";
// D19: a turn whose start keeps failing is failed `start_failed` after this.
export const LIBRARIAN_MAX_START_ATTEMPTS = 3;

export type LibrarianRuntimeDeps = {
  db?: Db;
  hosts?: ExecutionHosts;
  now?: () => Date;
};

type PreparedStart = {
  turnId: string;
  messageId: string | null;
  runId: string;
  assignmentId: string;
  conversationId: string;
  ownerId: string;
  variant: LibrarianPromptVariant;
  runner: RunnerSnapshot;
  mode: "resume" | "new";
  resumeSessionId: string | null;
  freshPrompt: string;
  resumePrompt: string;
  epoch: number;
  tokenSecret: string | null;
  deadlineAt: Date;
  startAttempt: number;
  hasUndeliveredAnswer: boolean;
  mediaCardIds: string[];
  mediaQuestionVersion: "2" | undefined;
};

type StartRefusal = { refused: true; reason: string };

class StartSupersededError extends Error {
  constructor() {
    super("Librarian start attempt was superseded");
  }
}

async function renewStartLease(
  db: Db,
  turnId: string,
  startAttempt: number,
  assignmentId: string,
): Promise<void> {
  const renewed = await db
    .update(librarianTurns)
    .set({ startLeaseAt: new Date() })
    .where(
      and(
        eq(librarianTurns.id, turnId),
        eq(librarianTurns.status, "running"),
        eq(librarianTurns.startAttempts, startAttempt),
        sql`EXISTS (SELECT 1 FROM librarian_conversations c JOIN runs r ON r.id=c.run_id WHERE c.id=${librarianTurns.conversationId} AND r.execution_assignment_id=${assignmentId})`,
      ),
    )
    .returning({ id: librarianTurns.id });

  if (renewed.length === 0) throw new StartSupersededError();
}

async function assertCurrentStart(
  db: Db,
  turnId: string,
  startAttempt: number,
  assignmentId: string,
): Promise<void> {
  const [turn] = await db
    .select({ id: librarianTurns.id })
    .from(librarianTurns)
    .where(
      and(
        eq(librarianTurns.id, turnId),
        eq(librarianTurns.status, "running"),
        eq(librarianTurns.startAttempts, startAttempt),
        sql`EXISTS (SELECT 1 FROM librarian_conversations c JOIN runs r ON r.id=c.run_id WHERE c.id=${librarianTurns.conversationId} AND r.execution_assignment_id=${assignmentId})`,
      ),
    );

  if (!turn) throw new StartSupersededError();
}

async function latestFingerprint(
  tx: Db,
  conversationId: string,
): Promise<string | null> {
  const [row] = await tx
    .select({ fingerprint: librarianContextSnapshots.authzFingerprint })
    .from(librarianContextSnapshots)
    .innerJoin(
      librarianTurns,
      eq(librarianTurns.id, librarianContextSnapshots.turnId),
    )
    .where(eq(librarianTurns.conversationId, conversationId))
    .orderBy(desc(librarianContextSnapshots.createdAt))
    .limit(1);

  return row?.fingerprint ?? null;
}

/** ONE transaction: re-checks the claim, bumps the context epoch on an authz
 * change, composes and snapshots the context, flips the turn `running` and
 * mints its token. Nothing reaches the host before this commits. */
async function prepareStart(
  db: Db,
  turnId: string,
  now: Date,
  prefetchedWorkspace: AmbientMemoryBundle | null,
): Promise<PreparedStart | StartRefusal> {
  return db.transaction(async (tx) => {
    const [ref] = await tx
      .select({ userId: librarianConversations.userId, role: users.role })
      .from(librarianTurns)
      .innerJoin(
        librarianConversations,
        eq(librarianConversations.id, librarianTurns.conversationId),
      )
      .innerJoin(users, eq(users.id, librarianConversations.userId))
      .where(eq(librarianTurns.id, turnId));

    if (!ref) return { refused: true, reason: "turn_missing" };
    const locked = await lockOwnerConversation(tx, ref.userId);
    const [turn] = await tx
      .select()
      .from(librarianTurns)
      .where(eq(librarianTurns.id, turnId))
      .for("update");

    if (
      !turn ||
      !(turn.status === "admitted" || turn.status === "running") ||
      turn.startAttempts >= LIBRARIAN_MAX_START_ATTEMPTS
    )
      return { refused: true, reason: `turn_${turn?.status ?? "missing"}` };
    if (
      turn.status === "running" &&
      turn.startLeaseAt &&
      turn.startLeaseAt.getTime() > now.getTime() - 60_000
    )
      return { refused: true, reason: "start_in_progress" };
    const runId = locked.conversation.runId;
    const [run] = runId
      ? await tx
          .select({
            status: runs.status,
            assignmentId: runs.executionAssignmentId,
          })
          .from(runs)
          .where(eq(runs.id, runId))
      : [];

    if (!runId || run?.status !== "Running" || !run.assignmentId)
      return { refused: true, reason: "run_not_claimed" };
    const settings = await readLibrarianSettings(tx);
    const runnerEntry = settings.runner;

    if (
      !runnerEntry ||
      !runnerEntry.enabled ||
      !runnerEntry.ready ||
      librarianRunnerIneligibility(runnerEntry)
    )
      return { refused: true, reason: "runner_unavailable" };
    const runner = snapshotRunner(runnerEntry);
    const authoring =
      turn.variant !== "summary"
        ? await readInstalledMemoryAuthoringSettings(tx)
        : null;
    const guide = turn.memoryAuthoringRevisionId
      ? await readMemoryAuthoringRevision(tx, turn.memoryAuthoringRevisionId)
      : authoring?.authoringGuide;
    const language =
      turn.knowledgeLanguage ??
      locked.conversation.personalMemoryLanguage ??
      authoring?.knowledgeLanguage;
    const memoryContext = guide && language ? { guide, language } : null;
    const fingerprint = await computeAuthzFingerprint(tx, ref.userId);
    const previous = await latestFingerprint(tx, locked.conversation.id);
    let epoch = locked.conversation.contextEpoch;

    if (previous !== null && previous !== fingerprint) {
      epoch += 1;
      await tx
        .update(librarianConversations)
        .set({ contextEpoch: epoch, updatedAt: now })
        .where(eq(librarianConversations.id, locked.conversation.id));
      log.info(
        { conversationId: locked.conversation.id, epoch },
        "librarian context epoch bumped: authz changed",
      );
    }
    const [message] = turn.messageId
      ? await tx
          .select()
          .from(librarianMessages)
          .where(eq(librarianMessages.id, turn.messageId))
      : [];

    if (!message) return { refused: true, reason: "message_missing" };
    const priorRestrictions = (
      await visibleLibrarianTurnSources(tx, ref.userId, [turn.id])
    ).get(turn.id);

    if (!priorRestrictions)
      return { refused: true, reason: "source_access_changed" };
    let currentRestrictions = priorRestrictions;

    if (turn.variant === "summary" && message.authorKind !== "owner") {
      const sources = librarianMessageSources(
        message,
        await visibleLibrarianTurnSources(
          tx,
          ref.userId,
          message.turnId ? [message.turnId] : [],
        ),
      );

      if (!sources) return { refused: true, reason: "source_access_changed" };
      currentRestrictions = [...priorRestrictions, ...sources];
    }
    const answeredQuestions = await privateAnswerContext(tx, turn.id);
    const current: ComposerMessage = {
      id: message.id,
      seq: BigInt(message.seq),
      authorKind: turn.variant === "summary" ? "librarian" : "owner",
      body: answeredQuestions.text
        ? [
            message.body,
            "Human answers to this turn:",
            answeredQuestions.text,
          ].join("\n\n")
        : message.body,
    };
    const subject =
      turn.variant === "summary"
        ? null
        : ((message.subject ?? null) as LibrarianSubject | null);
    const [destination] =
      subject?.projectSlug && memoryContext
        ? await tx
            .select({ language: projects.knowledgeLanguage, id: projects.id })
            .from(projects)
            .where(eq(projects.slug, subject.projectSlug))
            .limit(1)
        : [];
    const destinationVisible =
      destination &&
      (await getVisibleProjectIds(ref.userId, ref.role, tx)).includes(
        destination.id,
      );
    const destinationLanguage = destinationVisible
      ? (destination.language ?? authoring?.knowledgeLanguage)
      : null;
    const instructionsVersion =
      turn.variant === "summary"
        ? "summary-v1"
        : memoryContext
          ? `${LIBRARIAN_INSTRUCTIONS_VERSION}:${memoryContext.guide.revision}:${memoryContext.language}:${destinationVisible ? destination.id : "personal"}:${destinationLanguage ?? "none"}`
          : LIBRARIAN_INSTRUCTIONS_VERSION;
    const retrieved = await retrieveLibrarianContext(tx, {
      ownerId: ref.userId,
      segmentId: turn.segmentId,
      beforeSeq: BigInt(message.seq),
      forgetGeneration: locked.conversation.forgetGeneration,
      historyGeneration: locked.conversation.historyGeneration,
      useMemory: locked.conversation.memoryEnabledNextSegment,
      queryText: message.body,
      includeWorkspaceKnowledge: subject?.includeWorkspaceKnowledge ?? true,
    });

    let workspaceKnowledgeBlock: string | null = null;
    let workspaceRestrictions: KnowledgeAccessRestriction[] = [];
    let workspaceSnapshotPayload: {
      query: string;
      queryHash: string;
      retrievalMode: "hybrid" | "lexical-only";
      embeddingModel: string | null;
      returnedItems: AmbientMemoryBundle["returnedItems"];
      renderedChars: number;
      scopeCounts: Record<AmbientScope, number>;
    } | null = null;

    if (
      turn.variant === "owner_message" &&
      prefetchedWorkspace &&
      prefetchedWorkspace.facts.length > 0 &&
      subject?.includeWorkspaceKnowledge !== false &&
      !isPurePersonalMemoryDirective(message.body, subject)
    ) {
      const [ownerRow] = await tx
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, ref.userId))
        .limit(1);
      const visibleIds = ownerRow
        ? await getVisibleProjectIds(ref.userId, ownerRow.role, tx)
        : [];
      const visibleProjects =
        visibleIds.length > 0
          ? await tx
              .select({
                id: projects.id,
                slug: projects.slug,
                brainEnabled: projects.brainEnabled,
                ambientMemoryEnabled: projects.ambientMemoryEnabled,
              })
              .from(projects)
              .where(inArray(projects.id, visibleIds))
          : [];
      const subjectProjectId =
        typeof subject?.projectSlug === "string" &&
        subject.projectSlug.length > 0
          ? (visibleProjects.find((p) => p.slug === subject.projectSlug)?.id ??
            null)
          : null;
      const ambientEnabled = await isAmbientMemoryEnabledForLibrarian(
        tx,
        subjectProjectId,
      );

      if (ambientEnabled) {
        const eligibleProjectIds = new Set(
          visibleProjects
            .filter((p) => p.brainEnabled && p.ambientMemoryEnabled !== false)
            .map((p) => p.id),
        );
        const verifiedFacts: AmbientFact[] = [];

        for (const fact of prefetchedWorkspace.facts) {
          if (
            fact.scope === "project" &&
            (!fact.ownerId || !eligibleProjectIds.has(fact.ownerId))
          ) {
            continue;
          }
          if (fact.restrictions.length > 0) {
            const checked = await visibleLibrarianCapture(tx, ref.userId, {
              schemaVersion: 2,
              state: "complete",
              generation: 1,
              restrictions: [...fact.restrictions],
            });

            if (checked === null) continue;
          }
          verifiedFacts.push(fact);
        }

        if (verifiedFacts.length > 0) {
          const formatted = formatAmbientPromptBlock(verifiedFacts);

          if (formatted.includedFacts.length > 0) {
            const includedKeys = new Set(
              formatted.includedFacts.map((f) => f.itemKey),
            );
            const scopeCounts: Record<AmbientScope, number> = {
              personal: 0,
              project: 0,
              company: 0,
              vault: 0,
            };

            for (const f of formatted.includedFacts) {
              scopeCounts[f.scope] += 1;
            }

            workspaceKnowledgeBlock = formatted.promptBlock;
            workspaceRestrictions = formatted.includedFacts.flatMap(
              (f) => f.restrictions,
            );
            workspaceSnapshotPayload = {
              query: prefetchedWorkspace.query,
              queryHash: prefetchedWorkspace.queryHash,
              retrievalMode:
                prefetchedWorkspace.retrievalMode === "hybrid" &&
                prefetchedWorkspace.embeddingModel !== null
                  ? "hybrid"
                  : "lexical-only",
              embeddingModel:
                prefetchedWorkspace.retrievalMode === "hybrid"
                  ? prefetchedWorkspace.embeddingModel
                  : null,
              returnedItems: prefetchedWorkspace.returnedItems.filter((item) =>
                includedKeys.has(item.itemKey),
              ),
              renderedChars: formatted.renderedChars,
              scopeCounts,
            };
          }
        }
      }
    }

    const composed = composeLibrarianContext({
      instructions:
        turn.variant === "summary"
          ? LIBRARIAN_SUMMARY_INSTRUCTIONS
          : [
              librarianInstructions(),
              memoryContext && formatMemoryAuthoringContext(memoryContext),
              destinationLanguage &&
                `For drafts published to the active project, use ${destinationLanguage === "ru" ? "Russian" : "English"}. Use the personal memory language above for My Memory.`,
            ]
              .filter(Boolean)
              .join("\n\n"),
      instructionsVersion,
      subject,
      history: retrieved.history,
      current,
      summaries: turn.variant === "summary" ? [] : retrieved.summaries,
      memoryItems: turn.variant === "summary" ? [] : retrieved.memoryItems,
      workspaceKnowledgeBlock,
      maxChars: librarianConfig().contextMaxChars,
    });
    const [session] = await tx
      .select({
        acpSessionId: runSessions.acpSessionId,
        hostSessionId: runSessions.hostSessionId,
        epoch: runSessions.librarianContextEpoch,
        runnerId: runSessions.runnerId,
        runnerSnapshot: runSessions.runnerSnapshot,
      })
      .from(runSessions)
      .where(
        and(
          eq(runSessions.runId, runId),
          eq(runSessions.sessionName, "default"),
        ),
      );
    // Session creation can commit before its first prompt reaches the host.
    const [delivered] =
      memoryContext && session?.hostSessionId
        ? await tx
            .select({
              instructionsVersion:
                librarianContextSnapshots.instructionsVersion,
            })
            .from(librarianTurns)
            .innerJoin(
              librarianContextSnapshots,
              eq(
                librarianContextSnapshots.id,
                librarianTurns.contextSnapshotId,
              ),
            )
            .innerJoin(
              executionCommands,
              eq(executionCommands.id, librarianTurns.memoryAuthoringCommandId),
            )
            .where(
              and(
                eq(librarianTurns.conversationId, locked.conversation.id),
                eq(executionCommands.runId, runId),
                eq(executionCommands.targetSessionId, session.hostSessionId),
                eq(executionCommands.kind, "session.prompt"),
                eq(executionCommands.state, "succeeded"),
              ),
            )
            .orderBy(desc(librarianTurns.startedAt), desc(librarianTurns.id))
            .limit(1)
        : [];
    const restrictions = canonicalKnowledgeRestrictions([
      ...currentRestrictions,
      ...answeredQuestions.sources,
      ...workspaceRestrictions,
      ...composed.messageIds.flatMap(
        (id) => retrieved.sourceMessages.get(id) ?? [],
      ),
      ...Object.keys(composed.summaryRevisions).flatMap(
        (id) => retrieved.sourceSummaries.get(id) ?? [],
      ),
      ...Object.keys(composed.memoryItemRevisions).flatMap(
        (id) => retrieved.sourceMemoryItems.get(id) ?? [],
      ),
    ]);

    if (
      !knowledgeRestrictionsSchema.safeParse(restrictions).success ||
      Buffer.byteLength(JSON.stringify(restrictions)) > 65536
    )
      return { refused: true, reason: "source_capture_limit" };
    try {
      await recheckLibrarianProjects(tx, ref.userId, restrictions);
    } catch (error) {
      if (!isMaisterError(error)) throw error;

      return { refused: true, reason: "source_access_changed" };
    }
    const mode =
      turn.variant === "summary" ||
      retrieved.guardedHistory ||
      restrictions.length > 0
        ? "new"
        : decideSessionMode({
            acpSessionId: session?.acpSessionId ?? null,
            sessionEpoch: session?.epoch ?? null,
            sessionRunnerId: session?.runnerId ?? null,
            sessionRunnerSnapshot:
              (session?.runnerSnapshot as RunnerSnapshot | null) ?? null,
            conversationEpoch: epoch,
            runnerId: runner.id,
            runnerSnapshot: runner,
            authoringCompatible: memoryContext
              ? delivered?.instructionsVersion === instructionsVersion
              : true,
          });

    await writeContextSnapshot(tx, {
      turnId,
      composed: {
        ...composed,
        messageIds: [...composed.messageIds, ...answeredQuestions.messageIds],
      },
      authzFingerprint: fingerprint,
      contextEpoch: epoch,
    });
    if (Object.keys(composed.memoryItemRevisions).length) {
      await tx.execute(sql`
        INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
        SELECT c.user_id,'librarian',${turn.id},${turn.id},i.id,r.revision,c.forget_generation
        FROM jsonb_each_text(${JSON.stringify(composed.memoryItemRevisions)}::jsonb) ref
        JOIN librarian_memory_items i ON i.id=ref.key
        JOIN librarian_memory_item_revisions r ON r.item_id=i.id AND r.revision=ref.value::int
        JOIN librarian_conversations c ON c.user_id=i.user_id
        WHERE i.user_id=${ref.userId} AND ${personalMemoryHasGovernedSource(sql`i.source_refs`)}
        ON CONFLICT DO NOTHING
      `);
    }
    await inheritLibrarianMemoryReceipts(tx, ref.userId, turn.id, {
      messageIds: composed.messageIds,
      summaryIds: Object.keys(composed.summaryRevisions),
    });
    if (workspaceSnapshotPayload) {
      await tx.execute(sql`
        INSERT INTO brain_snapshots (
          id, project_id, company_id, run_id, node_attempt_id,
          surface, librarian_turn_id, space_discussion_turn_id,
          scratch_message_id, scratch_turn_seq,
          actor_type, actor_id, trigger,
          query, query_hash, retrieval_mode, embedding_model,
          returned_items, rendered_chars, scope_counts, ranker_version
        )
        VALUES (
          ${randomUUID()}, NULL, NULL, NULL, NULL,
          'librarian', ${turnId}, NULL,
          NULL, NULL,
          'user', ${ref.userId}, 'ambient',
          ${workspaceSnapshotPayload.query}, ${workspaceSnapshotPayload.queryHash},
          ${workspaceSnapshotPayload.retrievalMode}, ${workspaceSnapshotPayload.embeddingModel},
          ${JSON.stringify(workspaceSnapshotPayload.returnedItems)}::jsonb,
          ${workspaceSnapshotPayload.renderedChars},
          ${JSON.stringify(workspaceSnapshotPayload.scopeCounts)}::jsonb,
          'hybrid-rrf-v2'
        )
        ON CONFLICT DO NOTHING
      `);
    }
    const deadlineAt = new Date(
      now.getTime() + librarianConfig().turnMaxMinutes * 60_000,
    );

    // A restarted start mints a fresh token: the previous secret died with the
    // process that held it.
    await revokeLibrarianTurnToken(turnId, tx);
    const token =
      turn.variant === "summary"
        ? null
        : await issueLibrarianTurnToken(
            {
              ownerUserId: ref.userId,
              turnId,
              scopes: [...scopesForLibrarianTurn(turn.variant)],
              expiresAt: deadlineAt,
            },
            tx,
          );

    await tx
      .update(librarianTurns)
      .set({
        status: "running",
        startedAt: turn.startedAt ?? now,
        startLeaseAt: now,
        deadlineAt,
        runnerSnapshot: runner as never,
        tokenId: token?.tokenId ?? null,
        ...(memoryContext && {
          memoryAuthoringRevisionId: memoryContext.guide.revision,
          knowledgeLanguage: memoryContext.language,
        }),
        ...(restrictions.length && {
          knowledgeAccess: {
            schemaVersion: 2 as const,
            state: "complete" as const,
            generation: (turn.knowledgeAccess?.generation ?? 0) + 1,
            restrictions,
          },
        }),
        startAttempts: turn.startAttempts + 1,
      })
      .where(eq(librarianTurns.id, turnId));
    log.info(
      {
        turnId,
        runId,
        from: turn.status,
        to: "running",
        mode,
        epoch,
        messages: composed.messageIds.length,
        chars: composed.charCount,
        truncated: composed.truncated,
        epochMatch: mode === "resume",
        sourceRestrictionCount: restrictions.length,
      },
      "librarian turn started",
    );

    return {
      turnId,
      messageId: turn.messageId ?? null,
      runId,
      assignmentId: run.assignmentId,
      conversationId: locked.conversation.id,
      ownerId: ref.userId,
      variant: turn.variant as LibrarianPromptVariant,
      runner,
      mode,
      resumeSessionId:
        mode === "resume" ? (session?.acpSessionId ?? null) : null,
      freshPrompt: composed.prompt,
      resumePrompt: composeResumePrompt({ subject, current }),
      epoch,
      tokenSecret: token?.secret ?? null,
      deadlineAt,
      startAttempt: turn.startAttempts + 1,
      hasUndeliveredAnswer: answeredQuestions.hasUndeliveredAnswer,
      mediaCardIds: answeredQuestions.mediaCardIds,
      mediaQuestionVersion:
        turn.variant === "owner_message" &&
        process.env.MAISTER_R3_LIBRARIAN_FILE_QUESTIONS === "1"
          ? await readMediaQuestionVersion(tx, run.assignmentId, runner)
          : undefined,
    };
  });
}

/** Ends the turn through the shared transaction and runs its after-commit. */
export async function endLibrarianTurn(
  db: Db,
  turnId: string,
  end: LibrarianTurnEnd,
  fromStatuses: readonly ("admitted" | "running")[] = ["running"],
  assignmentId?: string | null,
): Promise<boolean> {
  const finish = await db.transaction((tx) =>
    finishLibrarianTurnInTransaction(tx, {
      turnId,
      end,
      fromStatuses,
      assignmentId,
    }),
  );

  await afterLibrarianTurnFinished(db, finish);

  return finish !== null;
}

function sessionPayload(
  prepared: PreparedStart,
  resumeSessionId: string | null,
): Omit<CreateSessionPayload, "executionWorkspaceId"> {
  const facade =
    prepared.variant === "summary"
      ? null
      : librarianFacadeServer(prepared.tokenSecret!);

  return {
    stepId: LIBRARIAN_STEP_ID,
    sessionName: "default",
    executor: runnerExecutorInput(prepared.runner),
    runner: runnerSupervisorInput({ snapshot: prepared.runner }),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    adapterLaunch: mergeRunnerAdapterLaunch(prepared.runner),
    mcpServers: facade
      ? [
          {
            ...facade,
            ...(prepared.mediaQuestionVersion && {
              env: {
                ...facade.env,
                MAISTER_SCOPED_ASK_VERSION: prepared.mediaQuestionVersion,
              },
            }),
          },
        ]
      : [],
    // D5: L3 — an admitted MCP call never becomes a permission request that
    // would need a HITL row; L1 (the profile) decides first.
    autoApprovePermissions: true,
    enforcementProfile:
      prepared.variant === "summary"
        ? librarianSummaryEnforcementProfile()
        : librarianEnforcementProfile(),
  };
}

function isResumeRefusal(err: unknown): boolean {
  return (
    isMaisterError(err) &&
    (err.code === "CHECKPOINT" || err.code === "ACP_PROTOCOL")
  );
}

async function deferPrivateAnswerStart(
  db: Db,
  prepared: PreparedStart,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { conversation } = await lockOwnerConversation(tx, prepared.ownerId);

    await assertCurrentStart(
      tx,
      prepared.turnId,
      prepared.startAttempt,
      prepared.assignmentId,
    );
    if (conversation.resetState !== "none") throw new StartSupersededError();
    const park = await applyLibrarianPark(tx, prepared.runId);

    if (!park.parked || park.assignmentId !== prepared.assignmentId)
      throw new StartSupersededError();
    await revokeLibrarianTurnToken(prepared.turnId, tx);
    await tx
      .update(librarianTurns)
      .set({ status: "queued", startLeaseAt: null, deadlineAt: null })
      .where(eq(librarianTurns.id, prepared.turnId));
  });
}

/** ADR-185: runs one admitted turn end to end — context, token, session,
 * prompt — and returns once the turn's owner has applied its outcome.
 * A private answer can retry an unavailable host before prompt dispatch.
 * Other failures end the turn, cancelling a prompt already issued first. */
export async function startLibrarianTurn(
  turnId: string,
  deps: LibrarianRuntimeDeps = {},
): Promise<void> {
  const db = deps.db ?? (getDb() as unknown as Db);
  const now = (deps.now ?? (() => new Date()))();
  const [turn] = await db
    .select({ variant: librarianTurns.variant })
    .from(librarianTurns)
    .where(eq(librarianTurns.id, turnId));

  if (turn && turn.variant !== "summary") await readMemoryAuthoringSettings(db);

  const prefetchedWorkspace = await prefetchLibrarianWorkspaceBrain(
    db,
    turnId,
  ).catch((err) => {
    log.warn(
      { turnId, code: isMaisterError(err) ? err.code : "UNKNOWN" },
      "[LibrarianRetrieval.ambient] workspace Brain prefetch failed open",
    );

    return null;
  });
  const prepared = await prepareStart(db, turnId, now, prefetchedWorkspace);

  if ("refused" in prepared) {
    log.warn({ turnId, reason: prepared.reason }, "librarian turn not started");
    if (
      [
        "runner_unavailable",
        "source_access_changed",
        "source_capture_limit",
      ].includes(prepared.reason)
    )
      await endLibrarianTurn(
        db,
        turnId,
        {
          status: "failed",
          reason: "start_failed",
        },
        ["admitted", "running"],
      );

    return;
  }
  const hosts = deps.hosts ?? createExecutionHosts({ db });
  const lease = setInterval(() => {
    void renewStartLease(
      db,
      turnId,
      prepared.startAttempt,
      prepared.assignmentId,
    ).catch((err: unknown) => {
      if (err instanceof StartSupersededError) clearInterval(lease);
      else
        log.error(
          { turnId, startAttempt: prepared.startAttempt, err },
          "librarian start lease renewal failed",
        );
    });
  }, 15_000);

  lease.unref?.();
  const promptIssuedState: { sessionId: string | null } = { sessionId: null };
  let client: Awaited<ReturnType<ExecutionHosts["forAssignment"]>> | null =
    null;
  const deadline = setTimeout(
    () => {
      void (async () => {
        await assertCurrentStart(
          db,
          turnId,
          prepared.startAttempt,
          prepared.assignmentId,
        );
        if (promptIssuedState.sessionId && client)
          await client
            .cancelPrompt(promptIssuedState.sessionId)
            .catch(() => {});
        await endLibrarianTurn(
          db,
          turnId,
          {
            status: "failed",
            reason: "deadline",
          },
          ["running"],
          prepared.assignmentId,
        );
      })().catch((err: unknown) =>
        log.error(
          { turnId, err: err instanceof Error ? err.message : String(err) },
          "librarian deadline handling failed",
        ),
      );
    },
    Math.max(0, prepared.deadlineAt.getTime() - Date.now()),
  );

  deadline.unref?.();
  try {
    client = (
      await hosts.executionFor(prepared.runId, {
        assignmentId: prepared.assignmentId,
      })
    ).client;
    const bound = client;
    const cwd = await ensureLibrarianWorkspace(prepared.conversationId);

    if (prepared.variant === "summary")
      await materializeLibrarianSummaryAdapterSettings(
        cwd,
        prepared.runner.capabilityAgent,
      );
    else
      await materializeLibrarianAdapterSettings(
        cwd,
        prepared.runner.capabilityAgent,
      );
    let session: Awaited<ReturnType<typeof bound.createOwnedSession>> | null =
      null;
    let prompt = prepared.freshPrompt;
    let freshOrdinal = 0;

    if (prepared.mode === "resume" && prepared.resumeSessionId) {
      try {
        await renewStartLease(
          db,
          turnId,
          prepared.startAttempt,
          prepared.assignmentId,
        );
        session = await bound.createOwnedSession(
          {
            variant: "librarian",
            turnId,
            promptOrdinal: (prepared.startAttempt - 1) * 2,
          },
          async () => sessionPayload(prepared, prepared.resumeSessionId),
        );
        prompt = prepared.resumePrompt;
      } catch (err) {
        if (!isResumeRefusal(err)) throw err;
        log.warn(
          { turnId, code: isMaisterError(err) ? err.code : "UNKNOWN" },
          "librarian session/resume refused; starting a new session",
        );
        freshOrdinal = 1;
      }
    }
    if (!session) {
      await renewStartLease(
        db,
        turnId,
        prepared.startAttempt,
        prepared.assignmentId,
      );
      session = await bound.createOwnedSession(
        {
          variant: "librarian",
          turnId,
          promptOrdinal: (prepared.startAttempt - 1) * 2 + freshOrdinal,
        },
        async () => sessionPayload(prepared, null),
      );
      prompt = prepared.freshPrompt;
      await db.transaction(async (tx: Db) => {
        const [current] = await tx
          .select({ id: librarianTurns.id })
          .from(librarianTurns)
          .where(
            and(
              eq(librarianTurns.id, turnId),
              eq(librarianTurns.status, "running"),
              eq(librarianTurns.startAttempts, prepared.startAttempt),
            ),
          )
          .for("update");

        if (!current) throw new StartSupersededError();
        await tx
          .update(runSessions)
          .set({
            librarianContextEpoch: prepared.epoch,
            runnerId: prepared.runner.id,
            runnerSnapshot: prepared.runner as never,
            capabilityAgent: prepared.runner.capabilityAgent as never,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(runSessions.executionAssignmentId, prepared.assignmentId),
              eq(runSessions.runId, prepared.runId),
              eq(runSessions.sessionName, "default"),
            ),
          );
      });
    }
    const hostSessionId = session.hostSessionId;

    await renewStartLease(
      db,
      turnId,
      prepared.startAttempt,
      prepared.assignmentId,
    );

    const mediaRecipient = {
      client: bound,
      turnId,
      authorize: (tx: Db) =>
        privateQuestionFilesForTurn(
          tx,
          prepared.ownerId,
          turnId,
          prepared.startAttempt,
          prepared.mediaCardIds,
        ),
    };
    const resources = await prepareConversationQuestionMedia(
      db,
      mediaRecipient,
    );
    const messageMedia =
      prepared.variant !== "summary" && prepared.messageId
        ? await materializeDialogueAttachmentsToHost(db, {
            client: bound,
            owner: {
              ownerKind: "librarian_message",
              librarianMessageId: prepared.messageId,
            },
            scopeKey: `librarian:${turnId}:${prepared.assignmentId}`,
            existingBlockCount: 1 + resources.length,
          })
        : { contentBlocks: [], objectIds: [] };

    if (messageMedia.contentBlocks.length > 0) {
      log.info(
        {
          turnId,
          runId: prepared.runId,
          assignmentId: prepared.assignmentId,
          messageAttachmentCount: messageMedia.contentBlocks.length,
          questionAttachmentCount: resources.length,
        },
        "librarian turn message attachments materialized",
      );
    }
    const allMediaBlocks = [...resources, ...messageMedia.contentBlocks];
    const handle = await bound.prompt(
      hostSessionId,
      {
        stepId: LIBRARIAN_STEP_ID,
        prompt,
        ...(allMediaBlocks.length && {
          contentBlocks: [
            { type: "text" as const, text: prompt },
            ...allMediaBlocks,
          ],
        }),
      },
      {
        admitOwner: async (tx) => {
          if (prepared.mediaCardIds.length)
            await assertConversationQuestionMedia(
              tx,
              mediaRecipient,
              resources,
            );
          if (messageMedia.objectIds.length > 0) {
            await assertRuntimeObjectsReferenceable(tx, messageMedia.objectIds);
          }
          const admitted = await admitLibrarianPrompt(
            tx,
            bound,
            hostSessionId,
            {
              turnId,
              variant: prepared.variant,
              startAttempt: prepared.startAttempt,
            },
          );

          // Mark issued only after pre-dispatch DB admission succeeds so
          // admission failures do not trigger host_lost / cancelPrompt paths.
          promptIssuedState.sessionId = hostSessionId;

          return admitted;
        },
      },
    );

    await db
      .update(librarianTurns)
      .set({ memoryAuthoringCommandId: handle.commandId })
      .where(
        and(
          eq(librarianTurns.id, turnId),
          eq(librarianTurns.startAttempts, prepared.startAttempt),
          sql`${librarianTurns.memoryAuthoringRevisionId} IS NOT NULL`,
        ),
      );
    await bound.waitForPromptOwnerApplication(handle, {
      owners: librarianPromptOwners,
    });
  } catch (err) {
    if (err instanceof StartSupersededError) {
      log.warn(
        { turnId, startAttempt: prepared.startAttempt },
        "librarian start superseded by recovery",
      );

      return;
    }
    const superseded =
      isMaisterError(err) && err.details?.reason === "prompt_owner_superseded";

    if (superseded) return;
    try {
      await assertCurrentStart(
        db,
        turnId,
        prepared.startAttempt,
        prepared.assignmentId,
      );
    } catch (cause) {
      if (cause instanceof StartSupersededError) return;
      throw cause;
    }
    if (
      !promptIssuedState.sessionId &&
      prepared.hasUndeliveredAnswer &&
      prepared.startAttempt < LIBRARIAN_MAX_START_ATTEMPTS &&
      isMaisterError(err) &&
      err.code === "EXECUTOR_UNAVAILABLE"
    ) {
      try {
        await deferPrivateAnswerStart(db, prepared);
        log.warn(
          {
            turnId,
            runId: prepared.runId,
            startAttempt: prepared.startAttempt,
            reason: err.details?.reason,
          },
          "private answer start deferred until execution host is available",
        );
      } catch (cause) {
        if (!(cause instanceof StartSupersededError)) throw cause;
      }

      return;
    }
    log.error(
      {
        turnId,
        runId: prepared.runId,
        code: isMaisterError(err) ? err.code : "UNKNOWN",
        err: err instanceof Error ? err.message : String(err),
        promptIssued: promptIssuedState.sessionId !== null,
      },
      "librarian turn failed",
    );
    // Deferred release: a prompt already on the host is cancelled BEFORE the
    // turn is given up, and the token dies whatever else fails below.
    if (promptIssuedState.sessionId && client)
      await client
        .cancelPrompt(promptIssuedState.sessionId)
        .catch((cause: unknown) =>
          log.warn(
            {
              turnId,
              err: cause instanceof Error ? cause.message : String(cause),
            },
            "librarian prompt cancel failed",
          ),
        );
    await endLibrarianTurn(
      db,
      turnId,
      {
        status: "failed",
        reason: promptIssuedState.sessionId ? "host_lost" : "start_failed",
      },
      ["running"],
      prepared.assignmentId,
    ).catch((cause: unknown) =>
      log.error(
        {
          turnId,
          err: cause instanceof Error ? cause.message : String(cause),
        },
        "librarian turn could not be ended; the sweep will",
      ),
    );
  } finally {
    clearInterval(lease);
    clearTimeout(deadline);
  }
}
