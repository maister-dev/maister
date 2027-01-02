import "server-only";

import type { Db } from "./db";
import type { BoundClient } from "./client";
import type {
  CommandReceipt,
  CreateSessionPayload,
  ExecutionHostTransport,
} from "./contracts";
import type { CreateSessionResult } from "@/lib/supervisor-client";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { SessionCreateOwner } from "./create-intent";
import type { HostSessionId } from "./types";
import type { Logger } from "pino";
import type { ProtectedSessionSlot } from "./session-isolation";

import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { CommandEvidenceError } from "../../../runtime/command-evidence";
import { hasSessionCreateQuiescence } from "../../../runtime/session-create-quiescence";

import { assertAgentResumeCreateRequest } from "./agent-permission-handoff";
import { assertCommandReceipt } from "./command-receipt";
import {
  createIntentError,
  createOperationKey,
  latestOwnedCreate,
  lockCreateOwner,
  readCreateIntent,
  storeCreateIntent,
} from "./create-intent";
import {
  COMMAND_POLICY,
  errorRecord,
  isFencedError,
  isUnknownOutcome,
} from "./deliverer-policy";
import {
  assertDeliveryAuthority,
  assertDirectCreateDispatch,
  deliverCommand,
  deliveryFenced,
} from "./deliverer";
import { hasAddressedStop } from "./command-authority";
import { applyCreateAck, settleOwnedCreateReceipt } from "./create-ack";
import { OwnedCreateResultSchema } from "./create-session-result";
import { hostPressuredError, isHostPressureRefusal } from "./host-pressure";
import { buildEnvelope, issueCommand } from "./ledger";
import { lockConsensusDraftCommandAdmission } from "./consensus-command-admission";
import {
  casTransition,
  getCommand,
  markFailed,
  markFenced,
  requeueDelivering,
  type CommandTransportState,
} from "./commands";
import {
  holdOutboundCommandForReceipt,
  wasProvenUnsent,
} from "./outbound-command-continuity";
import { ensureSessionOutputIntents } from "./session-output-intents";
import { isReadoptableWorkspaceError } from "./adoption";
import {
  matchesCompanyFacade,
  matchesProjectRunFacade,
  ownsCompanyFacadeToken,
  ownsProjectFacadeToken,
} from "@/lib/execution-isolation/project-facade";
import {
  createContinuationObjectIds,
  type OwnedCreateContinuation,
} from "./create-continuation";
import { assertRuntimeObjectsReferenceable } from "./runtime-object-holds";
import { lockLogicalRunSession, staleSessionBinding } from "./session-binding";
import { asHostSessionId } from "./types";
import { projectPrivateCreateFailure } from "./private-create-failure";
import { transportForExecutionHost } from "./default-transport";
import { getHostById } from "./hosts";
import {
  foldUnsentSessionIsolationRetirement,
  readIsolationReceiptStore,
  retireUnsentTerminalSessionIsolation,
} from "./isolation-retirement";
import { foldProtectedCreateReceipt } from "./protected-create-receipt";
import { assertAddressedWorkspaceSessionAuthority } from "./workspace-input-authority";
import {
  assertCurrentSessionIsolation,
  assertSameProtectedCreate,
  buildOfflineSessionIntent,
  isolationCreateUnavailable,
  persistSessionIsolation,
  readOfflineAdmission,
  readProtectedSessionPredecessor,
} from "./session-isolation";

import { executionCommands, gateResults, nodeAttempts, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isTurnLostError } from "@/lib/reconcile-evidence";
import { redactPrivateLogger } from "./private-logger";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { pgErrorOf } from "@/lib/db/pg-error";
import { assertReadOnlySessionCreateEvidence } from "@/lib/agents/runner-readonly-evidence";

export type OwnedSessionOptions = Readonly<{
  assertCommit?: (tx: Db) => Promise<void>;
  /** Transactional hook invoked inside the admission transaction after `issueCommand` persists a new command and before COMMIT. */
  afterIssueCommand?: (tx: Db, command: ExecutionCommand) => Promise<void>;
  /** Release preparation ownership once the original create is durable and replayable. */
  onAdmitted?: () => Promise<void>;
  prepareContinuation?: () => Promise<OwnedCreateContinuation>;
  bindCredentials?: (
    tx: Db,
  ) => Promise<NonNullable<CreateSessionPayload["mcpServers"]>>;
}>;
export type { OwnedCreateContinuation } from "./create-continuation";

/** Server-only replay source. Its prompt and runtime configuration must never
 * enter a public receipt, DTO or diagnostic log.
 */
export async function readOwnedCreateContinuation(
  db: Db,
  client: BoundClient,
  owner: SessionCreateOwner,
): Promise<OwnedCreateContinuation | null> {
  return db
    .transaction(async (tx) => {
      const authority = {
        runId: client.assignment.runId,
        assignmentId: client.assignment.id,
        owner,
      };

      if (!(await lockCreateOwner(tx, authority, "create")))
        throw staleSessionBinding(authority.runId, authority.assignmentId);
      const original = await latestOwnedCreate(tx, authority);

      if (!original) return null;
      const { intent } = readCreateIntent(original, client.host.hostKey);

      if (
        !(await lockCreateOwner(
          tx,
          { ...authority, owner: intent.owner },
          "create",
        ))
      )
        throw staleSessionBinding(authority.runId, authority.assignmentId);

      return intent.continuation ?? null;
    })
    .catch((error: unknown) => {
      throw privateCreateFailure(error, client);
    });
}
export class SessionCreatePending extends MaisterError {
  constructor(
    commandId: string | null,
    cause?: unknown,
    operationKey?: string,
  ) {
    super(
      "PRECONDITION",
      "session creation awaits its original command result",
      {
        details: {
          reason: "session_create_pending",
          ...(commandId === null ? {} : { commandId }),
          ...(operationKey === undefined ? {} : { operationKey }),
        },
        ...(cause instanceof Error ? { cause } : {}),
      },
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function storedFailure(command: ExecutionCommand): MaisterError {
  const code = command.lastError?.code;

  if (typeof code !== "string" || !isMaisterErrorCode(code))
    throw createIntentError("create_failure_shape");

  return new MaisterError(code, "the original session creation was refused", {
    details: {
      ...(command.lastError?.details as Record<string, unknown> | undefined),
      commandId: command.id,
    },
  });
}

async function assertCreateReplacementQuiescence(
  db: Db,
  command: ExecutionCommand,
  failure: MaisterError,
): Promise<void> {
  const [current] = await db
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, command.id));

  if (!current || !hasSessionCreateQuiescence(current.receiptEvidence?.body))
    throw new SessionCreatePending(command.id, failure);
}

type OwnedSessionCreateInput = {
  db: Db;
  client: BoundClient;
  transport: ExecutionHostTransport;
  owner: SessionCreateOwner;
  preparePayload: () => Promise<
    Omit<CreateSessionPayload, "executionWorkspaceId" | "isolationIntent">
  >;
  options?: OwnedSessionOptions;
  logger: Logger;
};
type OwnedSessionCreateResult = CreateSessionResult & {
  hostSessionId: HostSessionId;
  sessionFallback: boolean;
};

function privateCreateFailure(
  error: unknown,
  client: BoundClient,
): MaisterError {
  const projected = projectPrivateCreateFailure(error, {
    runId: client.assignment.runId,
    assignmentId: client.assignment.id,
    assignmentEpoch: client.assignment.epoch,
  });

  if (
    projected !== error &&
    error instanceof SessionCreatePending &&
    typeof error.details?.commandId === "string"
  )
    return new SessionCreatePending(error.details.commandId, projected);

  return projected;
}

function createStorageFailure(
  error: unknown,
  client: BoundClient,
  commandId: string,
): MaisterError {
  const failure = privateCreateFailure(error, client);

  if (
    isMaisterError(error) ||
    (error &&
      typeof error === "object" &&
      "cause" in error &&
      failure === error.cause)
  )
    return failure;

  return new SessionCreatePending(commandId, failure);
}

/** The create payload factory is called only for a first admission. Restarts
 * use private original bytes; credentials/capabilities are not re-resolved.
 */
export async function createOwnedSession(
  input: OwnedSessionCreateInput,
): Promise<OwnedSessionCreateResult> {
  const knownCreate: { commandId: string | null } = { commandId: null };

  try {
    return await createOwnedSessionFromIntent(input, (commandId) => {
      knownCreate.commandId = commandId;
    });
  } catch (error) {
    if (knownCreate.commandId)
      throw createStorageFailure(error, input.client, knownCreate.commandId);
    throw privateCreateFailure(error, input.client);
  }
}

async function createOwnedSessionFromIntent(
  input: OwnedSessionCreateInput,
  recordKnownCreate: (commandId: string) => void,
): Promise<OwnedSessionCreateResult> {
  const { db, client, transport, owner } = input;
  const logger =
    owner.variant === "project_agent_conversation"
      ? redactPrivateLogger(input.logger)
      : input.logger;
  const authority = {
    runId: client.assignment.runId,
    assignmentId: client.assignment.id,
    owner,
  };
  const assertOwner = async (tx: Db): Promise<void> => {
    await input.options?.assertCommit?.(tx);
    if (!(await lockCreateOwner(tx, authority, "create")))
      throw staleSessionBinding(authority.runId, authority.assignmentId);
  };
  const assertSlotVacant = async (
    reader: Db,
    slot: ProtectedSessionSlot,
    cause?: unknown,
  ): Promise<void> => {
    const blocking = await readProtectedSessionPredecessor(reader, slot);

    if (blocking)
      throw new SessionCreatePending(
        blocking.command.id,
        cause,
        createOperationKey(owner),
      );
  };
  const recoverSlotPredecessor = async (
    slot: ProtectedSessionSlot,
  ): Promise<void> => {
    const blocking = await readProtectedSessionPredecessor(db, slot);

    if (!blocking) return;
    let unavailable: unknown;
    const now = new Date();
    try {
      if (
        blocking.command.attempts > 0 &&
        !blocking.claimToken &&
        (!blocking.nextRetryAt || blocking.nextRetryAt <= now) &&
        (blocking.state !== "held" || blocking.retryDeadlineAt > now)
      ) {
        const origin = await getHostById(db, blocking.command.executionHostId);
        if (
          origin?.hostKey === blocking.hostKey &&
          (await readIsolationReceiptStore(db, origin)) === blocking.storeId
        ) {
          const originalTransport =
            origin.id === client.host.id
              ? transport
              : transportForExecutionHost(origin);
          const receipt = await originalTransport.getCommandReceipt(
            blocking.command.id,
          );

          if (receipt?.evidenceV2?.isolationRetirement)
            await foldProtectedCreateReceipt(
              db, blocking.command, origin, receipt, { logger, now },
            );
        }
      }
    } catch (error) {
      if (
        !(error instanceof CommandEvidenceError) &&
        (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE")
      )
        throw error;
      unavailable = error;
      logger.warn(
        { commandId: blocking.command.id },
        "protected-create-predecessor-receipt-unavailable",
      );
    }
    await assertSlotVacant(db, slot, unavailable);
    // The receipt proves only the previous scope ended. Never carry authority
    // for a new turn across the original host's receipt lookup.
    await db.transaction(async (tx) => {
      await assertOwner(tx);
      if (await hasAddressedStop(tx, authority.runId, authority.assignmentId))
        isolationCreateUnavailable();
    });
  };
  let original: ExecutionCommand | undefined;

  try {
    original = await db.transaction(async (tx) => {
      await assertOwner(tx);
      const existing = await latestOwnedCreate(tx, authority);

      if (existing) {
        const { intent } = readCreateIntent(existing, client.host.hostKey);

        if (
          !(await lockCreateOwner(
            tx,
            { ...authority, owner: intent.owner },
            "create",
          ))
        )
          throw staleSessionBinding(authority.runId, authority.assignmentId);
      }

      return existing;
    });
  } catch (error) {
    const failure = privateCreateFailure(error, client);

    if (
      isMaisterError(error) ||
      failure === error ||
      (error &&
        typeof error === "object" &&
        "cause" in error &&
        failure === error.cause)
    )
      throw failure;
    // A failed lookup can hide an already admitted or created session. Retain
    // its owner without inventing a command ID; re-entry locks before reading.
    throw new SessionCreatePending(null, failure, createOperationKey(owner));
  }
  if (original) recordKnownCreate(original.id);
  const persistCreateRejection = async (
    command: ExecutionCommand,
  ): Promise<void> => {
    if (command.receiptEvidence) return;
    let receipt: CommandReceipt | null;

    try {
      receipt = await transport.getCommandReceipt(command.id);
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE")
        throw error;
      logger.warn(
        { commandId: command.id, runId: command.runId, code: error.code },
        "owned-create-rejection-receipt-unavailable",
      );

      return;
    }
    if (!receipt) {
      logger.warn(
        { commandId: command.id, runId: command.runId },
        "owned-create-rejection-receipt-missing",
      );

      return;
    }
    if (receipt.evidenceV2?.isolationRetirement) {
      await foldProtectedCreateReceipt(db, command, client.host, receipt, { logger, now: new Date() });
      return;
    }
    assertCommandReceipt(command, client.host.hostKey, receipt);
    if (
      receipt.phase !== "rejected" ||
      receipt.inflight ||
      receipt.httpStatus < 400 ||
      (!receipt.completedAt && !receipt.evidenceV2?.terminal)
    ) {
      logger.warn(
        {
          commandId: command.id,
          runId: command.runId,
          phase: receipt.phase,
          inflight: receipt.inflight,
          httpStatus: receipt.httpStatus,
        },
        "owned-create-rejection-not-proven",
      );

      return;
    }
    await db.transaction(async (tx) => {
      await assertOwner(tx);
      await tx
        .update(executionCommands)
        .set({ receiptEvidence: receipt })
        .where(
          and(
            eq(executionCommands.id, command.id),
            eq(executionCommands.state, "failed"),
            isNull(executionCommands.receiptEvidence),
          ),
        );
    });
    logger.info(
      {
        commandId: command.id,
        runId: command.runId,
        assignmentEpoch: command.assignmentEpoch,
      },
      "owned-create-rejection-recorded",
    );
  };
  let replacement: CreateSessionPayload | undefined;
  const failAndReload = async (
    commandId: string,
    attempts: number,
    error: Record<string, unknown>,
    transportState?: CommandTransportState,
  ): Promise<ExecutionCommand> => {
    await db.transaction(async (tx) => {
      await assertOwner(tx);
      await markFailed(tx, commandId, attempts, error, {
        logger,
        ...(transportState ? { transportState } : {}),
      });
    });
    const [reloaded] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, commandId));

    if (!reloaded) throw createIntentError("create_command_missing");

    return reloaded;
  };

  for (;;) {
    if (original?.state === "failed") {
      const { envelope, intent } = readCreateIntent(
        original,
        client.host.hostKey,
      );
      const failure = storedFailure(original);

      if (isUnknownOutcome(failure))
        throw new SessionCreatePending(original.id, failure);
      // ADR-183 D8: an outbox refusal is a park, not a failure. The deliverer
      // gives its first caller `host_pressured`; the stored failure this loop
      // re-reads must say the same, or the driver fails the node.
      if (isHostPressureRefusal(failure))
        throw hostPressuredError(failure, original.id);
      if (
        failure.code === "CHECKPOINT" &&
        "nodeAttemptId" in owner &&
        envelope.payload.resumeSessionId &&
        intent.generation < 2
      ) {
        const [attempt] = await db
          .select({ resume: nodeAttempts.actionResume })
          .from(nodeAttempts)
          .where(eq(nodeAttempts.id, owner.nodeAttemptId));

        const [evaluation] =
          owner.variant === "gate_ai" || owner.variant === "gate_skill"
            ? await db
                .select({ resume: gateResults.permissionResume })
                .from(gateResults)
                .where(eq(gateResults.id, owner.evaluationId))
            : [];

        if (
          ((attempt?.resume?.kind === "node_question" ||
            attempt?.resume?.kind === "permission" ||
            attempt?.resume?.kind === "permission_continue" ||
            attempt?.resume?.kind === "output_repair") &&
            attempt.resume.assignmentId === authority.assignmentId) ||
          evaluation?.resume?.assignmentId === authority.assignmentId
        ) {
          if (attempt?.resume?.kind === "output_repair") {
            logger.warn(
              {
                runId: authority.runId,
                nodeAttemptId: owner.nodeAttemptId,
                assignmentId: authority.assignmentId,
                reasonCode: "checkpoint_resume_refused",
              },
              "refusing silent fresh-session fallback for output_repair resume",
            );
          }
          throw failure;
        }
        await assertCreateReplacementQuiescence(db, original, failure);
        const { resumeSessionId, ...fresh } = envelope.payload;

        void resumeSessionId;
        replacement = fresh;
      } else if (
        isReadoptableWorkspaceError(failure) &&
        intent.generation < 2
      ) {
        await assertCreateReplacementQuiescence(db, original, failure);
        replacement = {
          ...envelope.payload,
          executionWorkspaceId: await client.ensureWorkspace({ force: true }),
        };
      } else if (isTurnLostError(original.lastError) && intent.generation < 2) {
        await assertCreateReplacementQuiescence(db, original, failure);
        // A lost logical turn is not process-exit evidence. The original host
        // must prove retirement before these stored bytes start a new process.
        replacement = { ...envelope.payload };
      } else throw failure;
      logger.warn(
        {
          runId: authority.runId,
          commandId: original.id,
          generation: intent.generation,
          code: failure.code,
        },
        "session-create-replacement-authorized",
      );
    }
    if (!original || replacement) {
      await assertAddressedWorkspaceSessionAuthority(db, authority.runId);
      const offline = await readOfflineAdmission(db, client.assignment, {
        owner,
        recoverPredecessor: async (slotName) => {
          const elected = await latestOwnedCreate(db, authority);

          await recoverSlotPredecessor({
            runId: authority.runId,
            sessionName: slotName,
            electedCommandId: elected?.id,
          });
        },
      });
      const bindsProtectedCompanyFacade = Boolean(
        offline &&
          input.options?.bindCredentials &&
          offline.companyId &&
          offline.slot.policy.mcpIds.includes("maister"),
      );
      const bindsProtectedProjectFacade = Boolean(
        offline &&
          input.options?.bindCredentials &&
          !offline.companyId &&
          offline.source.kind === "agent" &&
          offline.slot.sourceRevisions.project?.id &&
          offline.agentId &&
          offline.slot.policy.mcpIds.includes("maister"),
      );
      const bindsProtectedFacade =
        bindsProtectedCompanyFacade || bindsProtectedProjectFacade;
      if (
        offline &&
        (replacement || (input.options?.bindCredentials && !bindsProtectedFacade))
      )
        isolationCreateUnavailable();
      const prepared = replacement ?? await input.preparePayload();
      if (
        owner.variant === "project_agent_conversation"
          ? offline?.source.kind !== owner.variant ||
            prepared.purpose !== owner.variant ||
            !!replacement
          : prepared.purpose !== undefined
      )
        isolationCreateUnavailable();
      if ("isolationIntent" in prepared || "isolationBinding" in prepared)
        isolationCreateUnavailable();
      const payload = replacement ?? {
        ...prepared,
        executionWorkspaceId: await client.ensureWorkspace(),
      };
      const normalized = {
        ...payload,
        sessionName: payload.sessionName ?? "default",
      };
      if (
        bindsProtectedFacade &&
        (normalized.mcpServers ?? []).some(
          (server) => server.platformOrigin === "maister_facade",
        )
      )
        isolationCreateUnavailable();

      const commandId = randomUUID();
      const issuedAt = new Date();
      const protection =
        offline && !bindsProtectedFacade
          ? buildOfflineSessionIntent({
              ...offline,
              owner,
              commandId,
              issuedAt,
              request: normalized,
            })
          : null;
      if (!offline) await ensureSessionOutputIntents(db, client, normalized);
      const predecessor = original;
      const continuation = predecessor
        ? readCreateIntent(predecessor, client.host.hostKey).intent.continuation
        : await input.options?.prepareContinuation?.();

      const admission: { returnedCandidate: ExecutionCommand | null } = {
        returnedCandidate: null,
      };

      try {
        original = await db.transaction(async (tx) => {
          await lockConsensusDraftCommandAdmission(tx, authority.runId);
          await assertOwner(tx);
          if (owner.variant === "agent")
            await assertAgentResumeCreateRequest(
              tx,
              authority.runId,
              owner.turnId,
              normalized,
            );
          const existing = await latestOwnedCreate(tx, authority);

          if (existing && existing.id !== predecessor?.id) {
            if (offline || existing.createIntent?.isolationIntent) {
              const { envelope } = readCreateIntent(existing, client.host.hostKey);
              if (offline && bindsProtectedFacade) {
                const winnerFacades = (envelope.payload.mcpServers ?? []).filter(
                  (server) => server.platformOrigin === "maister_facade",
                );
                const winnerToken =
                  winnerFacades[0]?.env?.MAISTER_PROJECT_TOKEN;
                const validWinnerFacade = bindsProtectedCompanyFacade
                  ? matchesCompanyFacade(winnerFacades, offline.webOrigin) &&
                    Boolean(winnerToken) &&
                    (await ownsCompanyFacadeToken(
                      tx,
                      {
                        runId: authority.runId,
                        companyId: offline.companyId!,
                        agentId: offline.agentId,
                      },
                      winnerToken!,
                    ))
                  : matchesProjectRunFacade(winnerFacades, offline.webOrigin) &&
                    Boolean(winnerToken) &&
                    (await ownsProjectFacadeToken(
                      tx,
                      {
                        runId: authority.runId,
                        projectId: offline.slot.sourceRevisions.project!.id,
                        agentId: offline.agentId!,
                      },
                      winnerToken!,
                    ));

                if (!validWinnerFacade)
                  throw createIntentError("create_isolation_conflict");
                const candidateWithWinnerFacade = {
                  ...normalized,
                  mcpServers: [
                    ...(normalized.mcpServers ?? []),
                    ...winnerFacades,
                  ],
                };
                const candidateProtection = buildOfflineSessionIntent({
                  ...offline,
                  owner,
                  commandId,
                  issuedAt,
                  request: candidateWithWinnerFacade,
                });

                assertSameProtectedCreate(
                  envelope,
                  {
                    ...candidateWithWinnerFacade,
                    isolationIntent: candidateProtection,
                  },
                  issuedAt,
                );
              } else {
                assertSameProtectedCreate(
                  envelope,
                  {
                    ...normalized,
                    isolationIntent: protection ?? undefined,
                  },
                  issuedAt,
                );
              }
            }
            admission.returnedCandidate = existing;

            return existing;
          }
          if (predecessor && (!existing || existing.state !== "failed"))
            throw createIntentError("create_replacement_source");
          if (offline)
            await assertSlotVacant(tx, {
              runId: authority.runId,
              sessionName: normalized.sessionName,
            });
          await assertAddressedWorkspaceSessionAuthority(tx, authority.runId);
          if (owner.variant === "gate_chat") {
            const session = payload.sessionName
              ? await lockLogicalRunSession(tx, {
                  runId: authority.runId,
                  sessionName: payload.sessionName,
                })
              : null;

            if (
              !session?.runnerSnapshot ||
              !payload.resumeSessionId ||
              session.acpSessionId !== payload.resumeSessionId
            )
              throw new MaisterError(
                "CONFIG",
                "Gate chat create must resume its configured logical session",
                {
                  details: {
                    runId: authority.runId,
                    sessionName: payload.sessionName,
                  },
                },
              );
          }
          if (continuation)
            await assertRuntimeObjectsReferenceable(
              tx,
              createContinuationObjectIds(continuation),
            );
          let admittedPayload: CreateSessionPayload;

          if (offline && bindsProtectedFacade) {
            const boundServers = await input.options!.bindCredentials!(tx);
            const payloadWithFacade = {
              ...normalized,
              mcpServers: [...(normalized.mcpServers ?? []), ...boundServers],
            };
            const winnerProtection = buildOfflineSessionIntent({
              ...offline,
              owner,
              commandId,
              issuedAt,
              request: payloadWithFacade,
            });
            const facadeServer = boundServers.find(
              (server) => server.platformOrigin === "maister_facade",
            );
            const token = facadeServer?.env?.MAISTER_PROJECT_TOKEN;
            const validBoundToken = bindsProtectedCompanyFacade
              ? Boolean(token) &&
                (await ownsCompanyFacadeToken(
                  tx,
                  {
                    runId: authority.runId,
                    companyId: offline.companyId!,
                    agentId: offline.agentId,
                  },
                  token!,
                ))
              : Boolean(token) &&
                (await ownsProjectFacadeToken(
                  tx,
                  {
                    runId: authority.runId,
                    projectId: offline.slot.sourceRevisions.project!.id,
                    agentId: offline.agentId!,
                  },
                  token!,
                ));

            if (!validBoundToken) isolationCreateUnavailable();
            admittedPayload = {
              ...payloadWithFacade,
              isolationIntent: winnerProtection,
            };
          } else if (protection) {
            admittedPayload = { ...normalized, isolationIntent: protection };
          } else if (!predecessor && input.options?.bindCredentials) {
            admittedPayload = {
              ...normalized,
              mcpServers: [
                ...(normalized.mcpServers ?? []),
                ...(await input.options.bindCredentials(tx)),
              ],
            };
          } else {
            admittedPayload = normalized;
          }
          const envelope = buildEnvelope({
            commandId,
            kind: "session.create",
            hostKey: client.host.hostKey,
            assignmentId: client.assignment.id,
            assignmentEpoch: client.assignment.epoch,
            runId: authority.runId,
            payload: admittedPayload,
            issuedAt,
          });
          const intent = storeCreateIntent({
            owner,
            generation: predecessor
              ? readCreateIntent(predecessor, client.host.hostKey).intent
                  .generation + 1
              : 0,
            supersedesCommandId: predecessor?.id ?? null,
            sessionFallback: Boolean(
              predecessor &&
              (predecessor.createIntent?.sessionFallback ||
                (readCreateIntent(predecessor, client.host.hostKey).envelope
                  .payload.resumeSessionId &&
                  !normalized.resumeSessionId)),
            ),
            envelope,
            ...(continuation ? { continuation } : {}),
          });
          const issued = await issueCommand(tx, {
            id: commandId,
            now: issuedAt,
            assignment: client.assignment,
            host: client.host,
            kind: "session.create",
            payload: admittedPayload,
            createIntent: intent,
            maxAttempts: COMMAND_POLICY["session.create"].maxAttempts,
            logger,
          });

          await persistSessionIsolation(tx, issued.row);
          await input.options?.assertCommit?.(tx);
          if (!predecessor) {
            await input.options?.afterIssueCommand?.(tx, issued.row);
          }
          admission.returnedCandidate = issued.row;

          return issued.row;
        });
      } catch (error) {
        // Only a completed callback can have sent COMMIT. Its lost reply cannot
        // establish rollback, even when Drizzle subsequently sends ROLLBACK.
        const candidate = admission.returnedCandidate;
        const sqlState = pgErrorOf(error)?.code;
        const rolledBack =
          sqlState?.startsWith("23") ||
          (sqlState?.startsWith("40") && sqlState !== "40003");

        if (!candidate || rolledBack) throw error;
        const failure = privateCreateFailure(error, client);

        // The next continuation reacquires the same owner lock before reading
        // the operation key, serializing with a late server commit or rollback.
        // Do not add another potentially unavailable DB call to this catch.
        throw new SessionCreatePending(candidate.id, failure);
      }
      recordKnownCreate(original.id);
      replacement = undefined;
    }
    await input.options?.onAdmitted?.();
    const current = original;
    const { envelope, intent } = readCreateIntent(current, client.host.hostKey);
    const apply = (tx: Db, result: CreateSessionResult) =>
      applyCreateAck(tx, {
        commandId: current.id,
        runId: current.runId,
        assignmentId: current.executionAssignmentId,
        nodeAttemptId: "nodeAttemptId" in owner ? owner.nodeAttemptId : null,
        sessionName: envelope.payload.sessionName ?? "default",
        result: {
          ...result,
          steeringSupported: result.steeringSupported ?? null,
        },
      });
    const resultValue = (result: CreateSessionResult) => ({
      ...result,
      hostSessionId: asHostSessionId(result.sessionId),
      sessionFallback: intent.sessionFallback,
    });

    if (current.state === "succeeded") {
      const result = OwnedCreateResultSchema.safeParse(current.result);

      if (!result.success) throw createIntentError("create_result_shape");
      await db.transaction(async (tx) => {
        if ((await apply(tx, result.data)) !== "applied")
          throw staleSessionBinding(
            current.runId,
            current.executionAssignmentId,
          );
      });

      return resultValue(result.data);
    }
    if (current.state === "failed") continue;
    if (!["queued", "delivering"].includes(current.state))
      throw storedFailure(current);
    if (current.nextAttemptAt && current.nextAttemptAt.getTime() > Date.now())
      throw new SessionCreatePending(current.id);
    if (current.attempts > 0) {
      let receipt: CommandReceipt | null;

      try {
        receipt = await transport.getCommandReceipt(current.id);
      } catch (error) {
        if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE")
          throw error;
        throw new SessionCreatePending(current.id, error);
      }
      if (receipt) {
        if (receipt.evidenceV2?.isolationRetirement) {
          const retirement = await foldProtectedCreateReceipt(db, current, client.host, receipt, { logger, now: new Date() });
          if (retirement === "retired" && receipt.phase === "completed")
            throw staleSessionBinding(current.runId, current.executionAssignmentId);
          if (retirement === "retired" && receipt.phase === "rejected") {
            const settled = await getCommand(db, current.id);
            if (!settled) throw createIntentError("create_command_missing");
            original = settled;
            continue;
          }
          throw new SessionCreatePending(current.id);
        }
        assertCommandReceipt(current, client.host.hostKey, receipt);
        if (receipt.phase === "accepted") {
          // Neither V1 liveness nor an empty new registry proves the old OS
          // process retired. Keep the same create until terminal host proof.
          throw new SessionCreatePending(current.id);
        }
        if (receipt.phase === "rejected") {
          original = await failAndReload(
            current.id,
            current.attempts,
            receipt.body,
            "acknowledged",
          );
          await persistCreateRejection(original);
          continue;
        }
        const { bindingDisposition, result } = await db.transaction(async (tx) => {
          await assertOwner(tx);
          const completed = await settleOwnedCreateReceipt(tx, current, receipt, {
            logger, now: new Date(),
          });

          if (!completed) throw new SessionCreatePending(current.id);

          return { bindingDisposition: await apply(tx, completed), result: completed };
        });

        logger.info(
          {
            commandId: current.id,
            runId: current.runId,
            assignmentEpoch: current.assignmentEpoch,
            bindingDisposition,
          },
          "owned-create-receipt-folded",
        );

        // A dead incarnation cannot become active again, but that does not
        // erase the host's committed create receipt. Match deliverCommand's
        // historical ACK semantics: commit evidence before yielding authority.
        if (bindingDisposition === "stale")
          throw staleSessionBinding(
            current.runId,
            current.executionAssignmentId,
          );

        return resultValue(result);
      }
    }
    let activeCommand = current;

    if (current.state === "delivering") {
      // A missing receipt can precede the original POST. Reclaiming a live
      // attempt would fence its ACK even when both drivers own the same Run.
      if (!wasProvenUnsent(current)) {
        const startedAt = current.deliveringSince ?? current.updatedAt;

        if (
          Date.now() - startedAt.getTime() <
          COMMAND_POLICY["session.create"].timeoutMs
        )
          throw new SessionCreatePending(current.id);
        if (client.host.kind === "outbound") {
          await holdOutboundCommandForReceipt(db, current, new Date());
          throw new SessionCreatePending(current.id);
        }
      }
      const requeued = await db.transaction(async (tx) => {
        await lockConsensusDraftCommandAdmission(tx, current.runId);
        await assertOwner(tx);

        return requeueDelivering(tx, current.id, {
          logger,
          where: eq(executionCommands.attempts, current.attempts),
        });
      });

      if (!requeued.changed || !requeued.row)
        throw new SessionCreatePending(current.id);
      activeCommand = requeued.row;
    } else if (
      current.attempts > 0 &&
      client.host.kind === "outbound" &&
      !wasProvenUnsent(current)
    ) {
      await holdOutboundCommandForReceipt(db, current, new Date());
      throw new SessionCreatePending(current.id);
    }
    const unsentBeforeDelivery = wasProvenUnsent(activeCommand);
    const settlePreWireUnsent = async (
      refusal: unknown,
      expected: Readonly<{
        state: "queued" | "delivering";
        attempts: number;
        unsent: boolean;
      }>,
    ): Promise<void> => {
      if (!envelope.payload.isolationIntent || !expected.unsent) return;
      if (refusal instanceof SessionCreatePending || isUnknownOutcome(refusal))
        return;
      await db.transaction(async (tx) => {
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, activeCommand.runId))
          .for("no key update");
        const [locked] = await tx
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, activeCommand.id))
          .for("update");

        const expectedTransport =
          expected.state === "queued" ? "not_sent" : "dispatching";

        // Bind no-start settlement strictly to the caller's observed state and
        // attempt so a stale pre-claim caller can never retire another caller's
        // in-flight POST /sessions.
        if (
          !locked ||
          locked.state !== expected.state ||
          locked.attempts !== expected.attempts ||
          locked.transportState !== expectedTransport ||
          locked.acceptedAt ||
          locked.terminalEventId
        )
          return;
        if (expected.state === "queued" && !wasProvenUnsent(locked)) return;

        const baseError = errorRecord(refusal);
        const existingDetails =
          baseError.details &&
          typeof baseError.details === "object" &&
          !Array.isArray(baseError.details)
            ? (baseError.details as Record<string, unknown>)
            : {};
        const errorWithTransport = {
          ...baseError,
          details: { ...existingDetails, transport: "not_sent" },
        };
        let commandForFold = locked;

        if (!wasProvenUnsent(locked)) {
          const stamped = await casTransition(
            tx,
            locked.id,
            [expected.state],
            expected.attempts,
            { transportState: "not_sent", lastError: errorWithTransport },
            { logger },
          );

          if (!stamped.changed || !stamped.row) return;
          commandForFold = stamped.row;
        }
        const isolationRetirement = await foldUnsentSessionIsolationRetirement(
          tx,
          commandForFold,
          client.host.hostKey,
        );
        const reject = isFencedError(refusal) ? markFenced : markFailed;

        await reject(
          tx,
          commandForFold.id,
          commandForFold.attempts,
          { ...errorWithTransport, isolationRetirement },
          { logger, transportState: "not_sent" },
        );
      });
    };

    try {
      try {
        if (envelope.payload.isolationIntent) {
          const slot = {
            runId: authority.runId,
            sessionName: envelope.payload.sessionName ?? "default",
            electedCommandId: activeCommand.id,
          };

          await recoverSlotPredecessor(slot);
          await db.transaction(async (tx) => {
            if (!(await lockCreateOwner(tx, authority, "create")))
              throw staleSessionBinding(authority.runId, authority.assignmentId);
            await assertSlotVacant(tx, slot);
          });
        }
        await assertAddressedWorkspaceSessionAuthority(db, authority.runId);
        if (envelope.payload.isolationIntent)
          await assertDeliveryAuthority(db, activeCommand, envelope);
        await assertCurrentSessionIsolation(
          db,
          client.assignment,
          activeCommand,
          envelope.payload,
        );
      } catch (preWireError) {
        await settlePreWireUnsent(preWireError, {
          state: "queued",
          attempts: activeCommand.attempts,
          unsent: unsentBeforeDelivery,
        });
        throw preWireError;
      }

      const result = await deliverCommand({
        db,
        command: activeCommand,
        envelope,
        logger,
        send: async (_env, delivery) => {
          const deliveringOwnership = {
            state: "delivering" as const,
            attempts: delivery.attempt,
            unsent: delivery.unsentBeforeClaim,
          };

          const verifyIsolation = async (): Promise<void> => {
            try {
              await assertCurrentSessionIsolation(
                db,
                client.assignment,
                delivery.command,
                envelope.payload,
              );
            } catch (isolationError) {
              await settlePreWireUnsent(isolationError, deliveringOwnership);
              throw isolationError;
            }
          };

          await verifyIsolation();
          if (!envelope.payload.isolationIntent)
            await assertReadOnlySessionCreateEvidence(envelope.payload, () =>
              transport.diagnostics({ refresh: true }),
            );

          return transport.createSession(envelope, {
            timeoutMs: COMMAND_POLICY["session.create"].timeoutMs,
            async beforePost() {
              // Inventory and MCP preparation can outlive the original authority.
              // Leave typed not_sent refusals to the deliverer's atomic onReject.
              if (envelope.payload.isolationIntent) await verifyIsolation();
              await db.transaction(async (tx) => {
                if (!(await lockCreateOwner(tx, authority, "create")))
                  throw deliveryFenced(delivery.command.id);
                await assertDirectCreateDispatch(tx, envelope, delivery.attempt);
              });
            },
          });
        },
        onAck: apply,
        ...(envelope.payload.isolationIntent
          ? {
              onReject: async (tx, rejectErr) => {
                const [terminal] = await tx
                  .select()
                  .from(executionCommands)
                  .where(eq(executionCommands.id, activeCommand.id))
                  .for("update");

                if (
                  terminal &&
                  (terminal.state === "fenced" ||
                    terminal.state === "failed") &&
                  terminal.transportState === "not_sent" &&
                  !terminal.acceptedAt &&
                  !terminal.terminalEventId &&
                  wasProvenUnsent(terminal) &&
                  !terminal.lastError?.isolationRetirement
                ) {
                  const isolationRetirement =
                    await retireUnsentTerminalSessionIsolation(
                      tx,
                      terminal,
                      client.host.hostKey,
                    );

                  await tx
                    .update(executionCommands)
                    .set({
                      lastError: {
                        ...(terminal.lastError ?? errorRecord(rejectErr)),
                        isolationRetirement,
                      },
                    })
                    .where(eq(executionCommands.id, terminal.id));
                }
              },
            }
          : {}),
      });

      return resultValue(result);
    } catch (originalError) {
      const error = privateCreateFailure(originalError, client);

      if (isFencedError(error)) {
        if (envelope.payload.isolationIntent) {
          await db.transaction(async (tx) => {
            await tx
              .select({ id: runs.id })
              .from(runs)
              .where(eq(runs.id, activeCommand.runId))
              .for("no key update");
            const [fenced] = await tx
              .select()
              .from(executionCommands)
              .where(eq(executionCommands.id, activeCommand.id))
              .for("update");

            if (
              fenced &&
              fenced.state === "fenced" &&
              fenced.transportState === "not_sent" &&
              !fenced.acceptedAt &&
              !fenced.terminalEventId &&
              wasProvenUnsent(fenced) &&
              !fenced.lastError?.isolationRetirement
            ) {
              const isolationRetirement =
                await retireUnsentTerminalSessionIsolation(
                  tx,
                  fenced,
                  client.host.hostKey,
                );

              await tx
                .update(executionCommands)
                .set({
                  lastError: {
                    ...(fenced.lastError ?? errorRecord(error)),
                    isolationRetirement,
                  },
                })
                .where(eq(executionCommands.id, fenced.id));
            }
          });
        }
        throw error;
      }
      let settled: ExecutionCommand | undefined;

      try {
        [settled] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, activeCommand.id));
      } catch (reloadError) {
        throw new SessionCreatePending(
          activeCommand.id,
          new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "The original session creation outcome cannot yet be read",
            {
              cause: error,
              details: {
                reason: "session_create_outcome_read_pending",
                diagnostics: privateCreateFailure(reloadError, client).details,
              },
            },
          ),
        );
      }

      if (!settled) throw createIntentError("create_command_missing");
      if (
        settled.state === "failed" &&
        isMaisterError(error) &&
        !isUnknownOutcome(error)
      ) {
        if (settled.attempts > 0 && !wasProvenUnsent(settled)) {
          await persistCreateRejection(settled);
        }
        original = settled;
        continue;
      }
      throw new SessionCreatePending(activeCommand.id, error);
    }
  }
}
