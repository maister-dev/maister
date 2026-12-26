import type {
  CommandReceipt,
  ExecutionHostTransport,
} from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { RuntimeEventConsumerTransport } from "@/lib/execution-host/events/consumer";
import type { RuntimeEventWireEnvelope } from "@/lib/execution-host/runtime-events";
import type { WorkspaceCommandReceipt } from "../../../../runtime/workspace-prepare";

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  computeIntegrityReceiptDigest,
  type WorkspaceIntegrityResultBase,
} from "../../../../runtime/operational-workspace";
import {
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  workspaceTerminalOutcome,
} from "../../../../runtime/workspace-prepare";

import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { admitInitialAgentPrompt } from "@/lib/agents/prompt-owner";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionEventStreams,
  executionEvents,
  executionHostSlotReservations,
  executionHosts,
  executionIsolationBindings,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  runResults,
  runSessionIncarnations,
  runSessions,
  runs,
  taskLaunchHostReservations,
  taskLaunchIntents,
  taskLaunchRequests,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import {
  createReceiptRequestDigest,
  normalizeCommandReceiptV2,
} from "@/lib/execution-host/command-receipt";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { recoverProtectedCreateStops } from "@/lib/execution-host/stop-protected-create";
import { makeIsolationApplied, makeV2CreateReceipt } from "@/test-support/isolation-create-receipt";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import {
  consumeRuntimeEventStreamOnce,
  resetRuntimeEventConsumersForTests,
  stopRuntimeEventConsumers,
} from "@/lib/execution-host/events/consumer";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import { projectCanonicalSessionLifecycle } from "@/lib/execution-host/events/lifecycle-projector";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import { startProjectionWorker } from "@/lib/execution-host/events/projection-worker";
import { claimTerminalIsolationRetirements } from "@/lib/execution-host/isolation-retirement-claims";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import {
  COMMAND_REPLAY_GRACE_DAYS,
  retireEligibleCommands,
} from "@/lib/execution-host/retirement";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { findResumableOperationalPreserveClaim } from "@/lib/gc/operational-remote-disposition";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { transferTaskLaunchHostReservation } from "@/lib/execution-host/project-placement";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { rereadTaskAgentIsolationAuthority } from "@/lib/execution-isolation/agent-authority";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import { taskLaunchPolicyNeutralPreview } from "@/lib/tasks/launch-resolution";
import { attachFakeCanonicalEventSink, createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import { insertExistingTask } from "@/test-support/existing-task";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";

const DAY_MS = 24 * 60 * 60 * 1_000;

let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
let db: Db;
let resources: AsyncDisposableStack;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "isolation_interruption_matrix",
    poolMax: 8,
  });
}, 180_000);

afterAll(() => template?.stop());

beforeEach(async () => {
  const current = await startIsolationDatabaseCase(template);

  database = current.database;
  db = database.db;
  resources = current.resources;
  resources.defer(() => {
    resetRuntimeEventConsumersForTests();
    resetResolverForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  resources.defer(stopRuntimeEventConsumers);
});

describe("T37 interruption matrix (PostgreSQL multi-worker / two-replica)", () => {
  it("interrupts before durable acceptance leaving 0 reservations, 0 host effects, and 0 unretired bindings", async () => {
    const root = await ownedTempDirectory(resources, "iso-matrix-preaccept-");
    const { host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const createSession = vi.fn(fake.transport.createSession);

    // Clear the seed helper's completed reservation rows to observe clean zero-leak admission.
    await db
      .delete(taskLaunchHostReservations)
      .where(eq(taskLaunchHostReservations.runId, assignment.runId));

    const replica1 = await createExecutionHosts({
      db,
      transport: { ...fake.transport, createSession },
    }).forAssignment(assignment);

    // 1a. Abort reservation + slot claim before durable commit on a fresh unreserved run
    const abortedRunId = randomUUID();
    const [baseRunForAbort] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, assignment.runId));
    const [baseIntentForAbort] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, baseRunForAbort.taskLaunchIntentId!));
    const abortSnapshot = baseIntentForAbort.settingsSnapshot as unknown as {
      sessions: Array<{ isolationDecision: unknown }>;
      isolationWorkspaceDecision: unknown;
    };

    await expect(
      db.transaction(async (tx) => {
        await tx.insert(runs).values({
          id: abortedRunId,
          projectId: baseRunForAbort.projectId,
          createdByUserId: baseRunForAbort.createdByUserId,
          runKind: "agent",
          agentKind: "code_delivery",
          agentId: baseRunForAbort.agentId,
          agentWorkspace: "worktree",
          status: "Pending",
          flowVersion: "agent",
          flowRevision: "manual",
          isolationCaptureVersion: 1,
          isolationDecisions: {
            slots: abortSnapshot.sessions.map((s) => s.isolationDecision),
            workspace: abortSnapshot.isolationWorkspaceDecision ?? null,
          } as unknown as typeof baseRunForAbort.isolationDecisions,
        });
        const abortedAssignment = await mintAssignment(tx, {
          runId: abortedRunId,
          hostId: host.id,
          reason: "launch",
        });

        await tx
          .insert(executionHostSlotReservations)
          .values({ assignmentId: abortedAssignment.id })
          .onConflictDoNothing();
        throw new Error("Simulated crash before acceptance commit");
      }),
    ).rejects.toThrow("Simulated crash before acceptance commit");

    expect(
      await db
        .select()
        .from(executionHostSlotReservations)
        .innerJoin(
          executionAssignments,
          eq(
            executionAssignments.id,
            executionHostSlotReservations.assignmentId,
          ),
        )
        .where(eq(executionAssignments.runId, abortedRunId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(taskLaunchHostReservations)
        .where(eq(taskLaunchHostReservations.runId, abortedRunId)),
    ).toEqual([]);

    // 1b. Abort protected create admission inside afterIssueCommand before COMMIT
    await expect(
      replica1.createOwnedSession(owner, async () => payload, {
        afterIssueCommand: async () => {
          throw new MaisterError(
            "CRASH",
            "Simulated worker death before commit",
          );
        },
      }),
    ).rejects.toMatchObject({ code: "CRASH" });

    expect(createSession).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, assignment.runId),
            eq(executionCommands.kind, "session.create"),
          ),
        ),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, assignment.runId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, assignment.runId)),
    ).toEqual([]);
  });

  it("interrupts after launch before OS acknowledgement: 2nd recovery worker holds when ambiguous and reconciles once when receipt settles", async () => {
    const root = await ownedTempDirectory(resources, "iso-matrix-os-ack-");
    const { host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const sessionId = randomUUID();
    const executionId = randomUUID();
    const streamId = randomUUID();
    let hostReceipt: CommandReceipt | null = null;
    const createSession = vi.fn<typeof fake.transport.createSession>(
      async () => {
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "OS ACK interrupted", {
          details: { transport: UNKNOWN_OUTCOME_DETAIL },
        });
      },
    );
    const getCommandReceipt = vi.fn(async () => hostReceipt);

    const replica1 = await createExecutionHosts({
      db,
      transport: { ...fake.transport, createSession, getCommandReceipt },
    }).forAssignment(assignment);

    await expect(
      replica1.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending" },
    });

    const [cmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, assignment.runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    const { envelope } = readCreateIntent(cmd, host.hostKey);

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(
      await db
        .select()
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, assignment.runId)),
    ).toEqual([]);

    // 2a. Receipt unavailable / ambiguous (`null`): 2nd worker moves binding to `held` and never issues a 2nd create
    const [bindingBefore] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, cmd.id));

    expect(bindingBefore.state).toBe("pending");
    await db
      .update(executionCommands)
      .set({ state: "delivering", deliveringSince: cmd.createdAt })
      .where(eq(executionCommands.id, cmd.id));

    const recoverReplica2 = (at: Date) =>
      recoverExecutionCommands({
        db,
        now: () => at,
        graceMs: 0,
        transport: { ...fake.transport, createSession, getCommandReceipt },
      });

    // Ambiguous receipt (`accepted` with no terminal/applied proof) keeps binding unapplied and zero duplicate creates
    hostReceipt = {
      commandId: cmd.id,
      runId: assignment.runId,
      kind: "session.create",
      assignmentEpoch: assignment.epoch,
      phase: "accepted",
      httpStatus: 202,
      receivedAt: cmd.createdAt.toISOString(),
      completedAt: null,
      eventId: null,
      inflight: true,
      body: {},
    };
    const r1 = await recoverReplica2(new Date(cmd.createdAt.getTime() + 1_000));

    expect(r1.errors).toEqual([]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(
      await db
        .select()
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, assignment.runId)),
    ).toEqual([]);

    // Now move command into terminal retirement discovery (`failed` / unconfirmed) to verify `held` on null receipt
    await db
      .update(executionCommands)
      .set({ state: "failed", completedAt: cmd.createdAt })
      .where(eq(executionCommands.id, cmd.id));
    hostReceipt = null;
    await recoverReplica2(new Date(cmd.createdAt.getTime() + 2_000));
    const [held] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, bindingBefore.id));

    expect(held).toMatchObject({
      state: "held",
      holdReason: "receipt_unavailable",
      physicalRetiredAt: null,
    });
    expect(createSession).toHaveBeenCalledTimes(1);

    // 2b. Host later returns verified v2 receipt with scope_empty retirement -> 2nd worker settles once
    hostReceipt = makeV2CreateReceipt({
      envelope,
      hostKey: host.hostKey,
      sessionId,
      acpSessionId: "acp-os-ack",
      executionId,
      streamId,
      sequence: "0",
      retired: {
        reason: "scope_empty",
        observedAt: new Date(cmd.createdAt.getTime() + 3_000).toISOString(),
      },
    });
    const r2 = await recoverReplica2(held.nextRetryAt!);

    expect(r2).toMatchObject({ folded: 1, redelivered: 0, errors: [] });
    expect(createSession).toHaveBeenCalledTimes(1);
    const [retired] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, bindingBefore.id));

    expect(retired).toMatchObject({
      state: "retired",
      retirementKind: "scope_empty",
      executionId,
    });
  });

  it.each(["receipt_first", "event_first"] as const)(
    "interrupts before Web binding (%s): 2nd Web replica folds receipt and session.created into 1 incarnation with 0 duplicate creates/prompts",
    async (order) => {
      const root = await ownedTempDirectory(
        resources,
        `iso-matrix-web-bind-${order}-`,
      );
      const { host, bootId, storeId, assignment, owner, payload } =
        await seedOwnedCreate(database, root);
      const fake = createFakeExecutionHost({
        hostKey: host.hostKey,
        bootId,
        storeId,
      });
      const sessionId = randomUUID();
      const executionId = randomUUID();
      const streamId = randomUUID();
      const eventId = randomUUID();
      const acpSessionId = `acp-bind-${order}`;
      let capturedReceipt: CommandReceipt | null = null;
      let capturedEnvelope:
        Parameters<ExecutionHostTransport["createSession"]>[0] | null = null;

      const createSession = vi.fn<typeof fake.transport.createSession>(
        async (envelope) => {
          capturedEnvelope = envelope;
          capturedReceipt = makeV2CreateReceipt({
            envelope,
            hostKey: host.hostKey,
            sessionId,
            acpSessionId,
            executionId,
            streamId,
            sequence: "0",
            eventId,
          });
          // Host committed session creation; Web replica 1 loses connection before binding
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Dropped 201 create ACK",
            {
              details: { transport: UNKNOWN_OUTCOME_DETAIL },
            },
          );
        },
      );
      const startPrompt = vi.fn<typeof fake.transport.startPrompt>(
        async (_sid, env) => ({
          commandId: env.command.id,
          state: "accepted",
        }),
      );

      const replica1 = await createExecutionHosts({
        db,
        transport: { ...fake.transport, createSession, startPrompt },
      }).forAssignment(assignment);

      await expect(
        replica1.createOwnedSession(owner, async () => payload),
      ).rejects.toMatchObject({
        details: { reason: "session_create_pending" },
      });
      expect(createSession).toHaveBeenCalledTimes(1);
      expect(
        await db
          .select()
          .from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.runId, assignment.runId)),
      ).toEqual([]);

      const [cmd] = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, assignment.runId),
            eq(executionCommands.kind, "session.create"),
          ),
        );
      const applied = makeIsolationApplied(
        capturedEnvelope!,
        sessionId,
        executionId,
      );
      const createdEvent: RuntimeEventWireEnvelope = {
        envelopeVersion: 1,
        eventId,
        hostKey: host.hostKey,
        hostBootId: bootId,
        streamId,
        sequence: "0",
        runId: assignment.runId,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        hostSessionId: sessionId,
        eventType: "session.created",
        occurredAt: cmd.createdAt.toISOString(),
        payloadSchema: "maister.session.created.v2",
        payload: {
          createdByCommandId: cmd.id,
          adapter: "codex",
          sessionName: "default",
          acpSessionId,
          steeringSupported: true,
          isolationApplied: applied,
        },
      };
      const replica2Transport: ExecutionHostTransport = {
        ...fake.transport,
        createSession,
        startPrompt,
        getCommandReceipt: vi.fn(async (id) =>
          id === cmd.id ? capturedReceipt : null,
        ),
        async *streamRuntimeEvents() {
          yield createdEvent;
        },
        acknowledgeRuntimeEvents: vi.fn(async (input) => ({
          streamId: input.streamId,
          acknowledgedThrough: input.throughSequence,
        })),
      };

      const runReceiptFold = async () => {
        expect(
          await recoverExecutionCommands({
            db,
            graceMs: 0,
            transport: replica2Transport,
          }),
        ).toMatchObject({ folded: 1, redelivered: 0, errors: [] });
      };
      const runEventConsumer = async () => {
        await consumeRuntimeEventStreamOnce({
          db,
          executionHostId: host.id,
          transport: replica2Transport as RuntimeEventConsumerTransport,
          owner: "replica-2",
          maxEvents: 1,
        });
        await projectCanonicalSessionLifecycle({
          db,
          runId: assignment.runId,
        });
      };

      if (order === "receipt_first") {
        await runReceiptFold();
        await runEventConsumer();
      } else {
        await runEventConsumer();
        await runReceiptFold();
      }

      const incarnations = await db
        .select()
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, assignment.runId));
      const bindings = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, assignment.runId));

      expect(incarnations).toHaveLength(1);
      expect(incarnations[0]).toMatchObject({
        hostSessionId: sessionId,
        acpSessionId,
        state: "active",
      });
      expect(bindings).toHaveLength(1);
      expect(bindings[0]).toMatchObject({
        commandId: cmd.id,
        incarnationId: incarnations[0].id,
        executionId,
        state: "applied",
      });

      // Second replica calling createOwnedSession reuses folded result without creating a second session
      const replica2Client = await createExecutionHosts({
        db,
        transport: replica2Transport,
      }).forAssignment(assignment);
      const replayedCreate = await replica2Client.createOwnedSession(
        owner,
        async () => {
          throw new Error("Must not re-prepare create payload");
        },
      );

      expect(replayedCreate.sessionId).toBe(sessionId);
      expect(createSession).toHaveBeenCalledTimes(1);

      // Admitting and re-admitting prompt sends exactly 1 session.prompt
      const promptInput = { stepId: "agent", prompt: "single prompt" };
      const admit = (tx: Db) =>
        admitInitialAgentPrompt(
          tx,
          replica2Client,
          replayedCreate.hostSessionId,
        );
      const h1 = await replica2Client.prompt(
        replayedCreate.hostSessionId,
        promptInput,
        { admitOwner: admit },
      );
      const h2 = await replica2Client.prompt(
        replayedCreate.hostSessionId,
        promptInput,
        { admitOwner: admit },
      );

      expect(h2).toEqual(h1);
      expect(startPrompt).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    "same assignment",
    "next assignment",
    "stop during recovery",
    "owner superseded during recovery",
  ] as const)(
    "interrupts at checkpoint: waits for scope_empty and rechecks successor authority (%s)",
    async (scenario) => {
      const root = await ownedTempDirectory(
        resources,
        "iso-matrix-checkpoint-",
      );
      const { fixture, host, bootId, storeId, assignment, owner, payload } =
        await seedOwnedCreate(database, root);
      const fake = createFakeExecutionHost({
        hostKey: host.hostKey,
        bootId,
        storeId,
      });
      const session1 = randomUUID();
      const execution1 = randomUUID();
      const session2 = randomUUID();
      const execution2 = randomUUID();
      const streamId = randomUUID();
      const turn2 = {
        variant: "agent",
        turnId: randomUUID(),
        promptOrdinal: 1,
      } as const;
      let createCalls = 0;
      let firstRetiredProofReady = false;
      const createSession = vi.fn<typeof fake.transport.createSession>(
        async (envelope) => {
          createCalls += 1;
          const sid = createCalls === 1 ? session1 : session2;
          const eid = createCalls === 1 ? execution1 : execution2;

          return {
            sessionId: sid,
            acpSessionId:
              envelope.payload.resumeSessionId ?? `acp-cp-${createCalls}`,
            steeringSupported: true,
            isolationApplied: makeIsolationApplied(envelope, sid, eid),
          };
        },
      );

      let firstCreateEnvelope:
        Parameters<ExecutionHostTransport["createSession"]>[0] | null = null;
      const wrappingCreate: ExecutionHostTransport["createSession"] = async (
        envelope,
      ) => {
        if (!firstCreateEnvelope) firstCreateEnvelope = envelope;

        return createSession(envelope);
      };
      const getCommandReceipt = vi.fn(async (commandId: string) => {
        if (
          firstCreateEnvelope &&
          commandId === firstCreateEnvelope.command.id
        ) {
          if (firstRetiredProofReady && scenario === "stop during recovery")
            await claimAddressedRunStop(db, assignment.runId, fixture.userId);
          if (
            firstRetiredProofReady &&
            scenario === "owner superseded during recovery"
          )
            await db
              .update(agentTurns)
              .set({ state: "superseded", completedAt: new Date() })
              .where(eq(agentTurns.id, turn2.turnId));

          return makeV2CreateReceipt({
            envelope: firstCreateEnvelope,
            hostKey: host.hostKey,
            sessionId: session1,
            acpSessionId: "acp-cp-1",
            executionId: execution1,
            streamId,
            sequence: "0",
            ...(firstRetiredProofReady
              ? {
                  retired: {
                    reason: "scope_empty",
                    observedAt: new Date(
                      Date.parse(firstCreateEnvelope.command.issuedAt) + 5_000,
                    ).toISOString(),
                  },
                }
              : {}),
          });
        }

        return null;
      });

      const worker1 = await createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          createSession: wrappingCreate,
          getCommandReceipt,
        },
      }).forAssignment(assignment);

      await worker1.createOwnedSession(owner, async () => payload);
      expect(createSession).toHaveBeenCalledTimes(1);

      // Checkpoint incarnation 1, simulating interruption before physical retirement is verified
      await attachFakeCanonicalEventSink(db, fake, host.id);
      fake.sessions.set(session1, {
        sessionId: session1,
        acpSessionId: "acp-cp-1",
        runId: assignment.runId,
        assignmentEpoch: assignment.epoch,
        assignmentId: assignment.id,
        executionWorkspaceId: assignment.executionWorkspaceId!,
        createdByCommandId: firstCreateEnvelope!.command.id,
        stepId: "agent",
        status: "live",
      });
      await worker1.checkpoint(session1);
      await db
        .update(agentTurns)
        .set({ state: "superseded", completedAt: new Date() })
        .where(eq(agentTurns.id, owner.turnId));

      const [runSession] = await db
        .select()
        .from(runSessions)
        .where(eq(runSessions.runId, assignment.runId));
      const wake = () =>
        db.transaction((tx) =>
          mintAssignment(tx, {
            runId: assignment.runId,
            hostId: host.id,
            reason: "resume",
          }),
        );
      let successor = assignment;

      if (scenario !== "same assignment") {
        await releaseAssignmentForRun(db, assignment.runId, "checkpointed");
        successor = await wake();
      }

      await db.insert(agentTurns).values({
        id: turn2.turnId,
        runId: assignment.runId,
        runSessionId: runSession.id,
        ordinal: 1,
        variant: "rework",
        logicalKey: "checkpoint-successor",
        prompt: "Continue after checkpoint.",
        state: "claimed",
        executionAssignmentId: successor.id,
        assignmentEpoch: successor.epoch,
      });

      const worker2 = await createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          createSession: wrappingCreate,
          getCommandReceipt,
        },
      }).forAssignment(successor);
      const prepare2 = vi.fn(async () => ({
        ...payload,
        resumeSessionId: "acp-cp-1",
      }));

      // A checkpoint alone does not prove that the old scope is empty.
      await expect(
        worker2.createOwnedSession(turn2, prepare2),
      ).rejects.toMatchObject({
        details: {
          reason: "session_create_pending",
          commandId: firstCreateEnvelope!.command.id,
        },
      });
      expect(prepare2).not.toHaveBeenCalled();
      expect(createSession).toHaveBeenCalledTimes(1);

      // A verified old receipt cannot authorize a successor after Stop or lost ownership.
      firstRetiredProofReady = true;
      const second = worker2.createOwnedSession(turn2, prepare2);
      const blocked =
        scenario === "stop during recovery" ||
        scenario === "owner superseded during recovery";

      if (blocked) {
        await expect(second).rejects.toMatchObject({
          details: {
            reason: scenario === "stop during recovery"
              ? "isolation_unavailable"
              : "assignment_fenced",
          },
        });
        expect(prepare2).not.toHaveBeenCalled();
        expect(createSession).toHaveBeenCalledTimes(1);
      } else {
        expect((await second).sessionId).toBe(session2);
        expect(prepare2).toHaveBeenCalledTimes(1);
        expect(createSession).toHaveBeenCalledTimes(2);
      }

      const bindings = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, assignment.runId));

      expect(bindings).toHaveLength(blocked ? 1 : 2);
      expect(
        bindings.find(
          (row) => row.commandId === firstCreateEnvelope!.command.id,
        ),
      ).toMatchObject({
        assignmentId: assignment.id,
        state: "retired",
        retirementKind: "scope_empty",
      });
      if (!blocked)
        expect(
          bindings.find((row) => row.executionId === execution2),
        ).toMatchObject({ assignmentId: successor.id, state: "applied" });
    },
  );

  describe("interrupts during cleanup (workspace.preserve / workspace.release) with single effect and no premature release", () => {
    async function seedCleanupFixture() {
      const root = await ownedTempDirectory(resources, "iso-matrix-cleanup-");
      const {
        fixture,
        host,
        bootId,
        storeId,
        assignment: baseAssignment,
      } = await seedOwnedCreate(database, root);
      const [baseRun] = await db
        .select()
        .from(runs)
        .where(eq(runs.id, baseAssignment.runId));
      const [baseIntent] = await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, baseRun.taskLaunchIntentId!));
      const intentSnapshot = baseIntent.settingsSnapshot as unknown as {
        sessions: Array<{ isolationDecision: unknown }>;
        isolationWorkspaceDecision: unknown;
      };

      const runId = randomUUID();
      const wsId = randomUUID();
      const resourceId = randomUUID();
      const handle = asExecutionWorkspaceId(`ws_${wsId.replaceAll("-", "")}`);
      const generation = 1;
      const now = new Date();
      const prepCmdId = randomUUID();
      const inputDigest = workspaceEvidenceDigest([]);
      const baseline = {
        version: 3,
        generation,
        resourceKind: "plain_directory",
        capturedAt: now.toISOString(),
        head: null,
        branch: null,
        observationId: randomUUID(),
        baselineDigest: "b".repeat(64),
        sourceDigest: inputDigest,
        sourceEntryCount: 0,
        materializationDigest: inputDigest,
        contextVectorDigest: null,
        owner: {
          kind: "execution_host",
          executionHostId: host.id,
          hostStoreId: storeId,
          scopeKind: "project",
          scopeId: fixture.projectId,
          resourceId,
          workspaceId: wsId,
          workspaceHandle: handle,
          workspaceGeneration: generation,
        },
        gitIdentity: null,
        indexDigest: null,
        indexContentDigest: null,
        historyDigest: null,
        gitConfigDigest: null,
        worktreeConfigDigest: null,
        refs: {},
      } as const;

      expect(isOperationalHostBaselineV3(baseline)).toBe(true);

      const baseEffective = await resolveEffectiveAgentDefinition(
        { agentId: baseRun.agentId!, projectId: fixture.projectId },
        db,
      );
      const opResultContract = buildOperationalContract({
        ...baseEffective,
        parsed: {
          ...baseEffective.parsed,
          kind: "operational",
          workspace: "none",
          completion: { contract: "operational_v1" },
        },
      });

      // Insert a clean host_owned operational Run from Pending -> Abandoned with workspace.prepare + baseline V3
      await db.insert(runs).values({
        id: runId,
        projectId: fixture.projectId,
        createdByUserId: baseRun.createdByUserId,
        runKind: "agent",
        agentKind: "operational",
        agentId: baseRun.agentId,
        agentWorkspace: "none",
        persistent: false,
        status: "Pending",
        flowVersion: "agent",
        flowRevision: "manual",
        executionDataPlaneMode: "canonical_events_v1",
        isolationCaptureVersion: 1,
        isolationDecisions: {
          slots: intentSnapshot.sessions.map((s) => s.isolationDecision),
          workspace: intentSnapshot.isolationWorkspaceDecision ?? null,
        } as unknown as typeof baseRun.isolationDecisions,
        resultContract:
          opResultContract as unknown as typeof baseRun.resultContract,
        operationalIntegrityBaseline: null,
      });
      const assignment = await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
      );

      await db.insert(workspaces).values({
        id: wsId,
        runId,
        projectId: fixture.projectId,
        branch: "fixture",
        baseCommit: "0".repeat(40),
        ownershipKind: "host_owned",
        executionHostId: host.id,
        preparationAssignmentId: assignment.id,
        workspaceGeneration: generation,
        workspaceInputDigest: inputDigest,
      });
      await db.insert(executionCommands).values({
        id: prepCmdId,
        runId,
        executionAssignmentId: assignment.id,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.prepare",
        targetSessionId: wsId,
        state: "succeeded",
        maxAttempts: 3,
        completedAt: now,
        payload: {
          mode: "emptyDirectory",
          inputDigest,
        },
        result: {
          workspace: {
            handle,
            generation,
            mode: "emptyDirectory",
            observedCommit: null,
          },
        },
      });
      await db
        .update(executionAssignments)
        .set({ executionWorkspaceId: handle })
        .where(eq(executionAssignments.id, assignment.id));
      await db
        .update(workspaces)
        .set({
          executionWorkspaceId: handle,
          workspaceMaterializationGeneration: generation,
        })
        .where(eq(workspaces.id, wsId));
      const advanceCmdId = randomUUID();
      const limitsDigest = "e".repeat(64);

      await db.insert(executionCommands).values({
        id: advanceCmdId,
        runId,
        executionAssignmentId: assignment.id,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.integrity.advance",
        targetSessionId: handle,
        state: "succeeded",
        maxAttempts: 3,
        completedAt: now,
        payload: {
          stage: "advance",
          workspaceGeneration: generation,
          attempt: 1,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: inputDigest,
          materializationDigest: inputDigest,
          limits: { digest: limitsDigest },
        },
        result: { verdict: "clean", generation },
      });
      await db
        .update(executionAssignments)
        .set({ state: "released", releasedReason: "completed", endedAt: now })
        .where(eq(executionAssignments.id, assignment.id));
      await db.insert(operationalWorkspaceResources).values({
        id: resourceId,
        runId,
        ownerKind: "project",
        projectId: fixture.projectId,
        role: "primary",
        ordinal: 0,
        workspaceId: wsId,
        resourceKind: "plain_directory",
        executionHostId: host.id,
        hostStoreId: storeId,
        executionWorkspaceId: handle,
        workspaceGeneration: generation,
        pinnedCommit: null,
        ownedBranchRef: null,
      });
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT set_config('maister.remote_operational_writer', 'v1', true)`,
        );
        await tx.insert(operationalIntegrityObservations).values({
          id: baseline.observationId,
          runId,
          resourceId,
          commandId: advanceCmdId,
          executionHostId: host.id,
          hostStoreId: storeId,
          bootId,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          stage: "advance",
          attempt: 1,
          priorGeneration: 0,
          generation,
          baselineDigest: baseline.baselineDigest,
          materializationDigest: inputDigest,
          contextVectorDigest: null,
          limitsSnapshot: { digest: limitsDigest },
          limitsDigest,
          verdict: "clean",
          counters: {},
          receiptDigest: "f".repeat(64),
          outboxSequence: 1n,
          observedAt: now,
        });
        const publishedValue = { schemaVersion: 1, outcome: "success" };

        await tx.insert(runResults).values({
          id: randomUUID(),
          runId,
          revision: 1,
          validity: "valid",
          schemaRef: opResultContract.schemaRef,
          schemaSha256: opResultContract.sha256,
          schemaVersion: opResultContract.schemaVersion,
          producerKind: "agent_session",
          producerRef: "session:default",
          value: publishedValue,
          valueBytes: Buffer.byteLength(JSON.stringify(publishedValue)),
          engineVersion: "3.18.0",
        });
        await tx
          .update(runs)
          .set({
            status: "Done",
            endedAt: now,
            operationalIntegrityBaseline: baseline,
            operationalTerminal: {
              version: 1,
              status: "Done",
              cause: "completed",
              effectiveOutcome: "success",
              successful: true,
              validation: "valid",
              integrity: "clean",
              baselineGeneration: generation,
              resultRevision: 1,
              reasonCodes: [],
              evidenceIds: [],
            } as unknown as typeof baseRun.operationalTerminal,
            operationalCleanup: {
              version: 1,
              state: "armed",
              revision: 1,
              armedAt: now.toISOString(),
              resourceKind: "plain_directory",
              workspace: "none",
              attempts: 0,
              dueAt: now.toISOString(),
              errorCode: null,
              evidenceIds: [],
              lease: null,
              removedAt: null,
              releasedAt: null,
              rearmReceipt: null,
            } as unknown as typeof baseRun.operationalCleanup,
          })
          .where(eq(runs.id, runId));
      });

      return { host, bootId, storeId, handle, generation, baseline, runId, wsId, now };
    }

    async function createCleanupHarness() {
      const { host, bootId, storeId, handle, generation, baseline, runId, wsId, now } =
        await seedCleanupFixture();

      const fake = createFakeExecutionHost({
        hostKey: host.hostKey,
        bootId,
        storeId,
      });
      const streamId = randomUUID();
      const receipts = new Map<string, WorkspaceCommandReceipt>();
      const emittedTerminalEvents = new Set<string>();
      let nextOutboxSeq = 0;
      let dropNextPreserveReply = true;
      let dropNextReleaseReply = true;
      let preserveSendCount = 0;
      let releaseSendCount = 0;

      const emitWorkspaceTerminalEvent = async (
        receipt: Extract<WorkspaceCommandReceipt, { phase: "completed" }>,
      ) => {
        if (emittedTerminalEvents.has(receipt.commandId)) return;
        emittedTerminalEvents.add(receipt.commandId);
        await ingestRuntimeEvent({
          db,
          executionHostId: host.id,
          envelope: {
            envelopeVersion: 2,
            eventId: receipt.eventId,
            hostKey: host.hostKey,
            hostBootId: bootId,
            streamId,
            sequence: String(nextOutboxSeq++),
            eventType: "workspace.command.terminal",
            payloadSchema: "maister.workspace.command.terminal.v1",
            occurredAt: new Date().toISOString(),
            payload: {
              commandId: receipt.commandId,
              requestSha256: receipt.requestSha256,
              outcomeSha256: receipt.outcomeSha256,
              phase: receipt.phase,
              operationId: receipt.operationId,
              target: receipt.target,
              owner: receipt.owner,
            },
          },
        });
      };

      const receiptServer = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        if (url.pathname === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ready",
              host: {
                hostKey: host.hostKey,
                bootId,
                protocolVersion: 1,
              },
              version: "1",
              uptimeMs: 1,
              checkedAt: new Date().toISOString(),
              sessions: { live: 0, exited: 0, crashed: 0 },
            }),
          );

          return;
        }
        if (url.pathname === "/capabilities") {
          const caps = await fake.transport.capabilities();

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ...caps,
              hostKey: host.hostKey,
              bootId,
              storeId,
              eventStream: true,
              asyncPrompt: true,
              runtimeObjects: true,
              workspaceProtocol: [1],
            }),
          );

          return;
        }
        if (url.pathname.startsWith("/v1/commands/")) {
          const commandId = decodeURIComponent(
            url.pathname.slice("/v1/commands/".length),
          );
          const receipt = receipts.get(commandId);

          if (!receipt) {
            res.writeHead(404);
            res.end();

            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(receipt));

          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) =>
        receiptServer.listen(0, "127.0.0.1", resolve),
      );
      resources.defer(
        () =>
          new Promise<void>((resolve, reject) =>
            receiptServer.close((error) => (error ? reject(error) : resolve())),
          ),
      );
      const receiptAddr = receiptServer.address();
      const receiptPort =
        typeof receiptAddr === "object" && receiptAddr ? receiptAddr.port : 0;

      const cleanupTransport: ExecutionHostTransport = {
        ...fake.transport,
        async capabilities(opts) {
          const caps = await fake.transport.capabilities(opts);

          if (!caps) return null;

          return {
            ...caps,
            hostKey: host.hostKey,
            bootId,
            storeId,
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
            dataPlaneVersion: "execution-host-data-plane.v1",
            workspaceProtocol: [1],
          };
        },
        async sendWorkspacePreparation() {},
        async sendWorkspaceMaterialization() {},
        async sendWorkspaceIntegrityCommand(_wsHandle, req) {
          if (req.payload.stage !== "verify") {
            throw new Error(`Unexpected integrity stage: ${req.payload.stage}`);
          }
          const target = { kind: "workspace" as const, handle, generation };
          const requestSha256 = workspaceCommandRequestDigest(req, {
            operationId: "stageCIntegrityVerify",
            target,
          });
          const resultBase: WorkspaceIntegrityResultBase = {
            commandId: req.command.id,
            runId,
            hostKey: host.hostKey,
            storeId,
            bootId,
            workspaceHandle: handle,
            workspaceGeneration: generation,
            requestSha256,
            stage: "verify",
            verifyPhase: req.payload.verifyPhase,
            generation,
            verdict: "clean",
            reasonCodes: [],
            baselineDigest: baseline.baselineDigest,
            sourceDigest: baseline.sourceDigest,
            sourceEntryCount: 0,
            materializationDigest: baseline.materializationDigest,
            contextVectorDigest: baseline.contextVectorDigest,
            head: null,
            branch: null,
            gitIdentity: null,
            indexDigest: null,
            indexContentDigest: null,
            historyDigest: null,
            gitConfigDigest: null,
            worktreeConfigDigest: null,
            refs: {},
            changedPaths: [],
            integrityLimit: null,
            counters: { entries: 0, bytes: 0, durationMs: 1 },
            snapshotId: null,
          };
          const integrityResult = {
            ...resultBase,
            receiptDigest: computeIntegrityReceiptDigest(resultBase),
          };
          const baseReceipt = {
            commandId: req.command.id,
            requestSha256,
            operationId: "stageCIntegrityVerify" as const,
            target,
            owner: req.owner,
            streamId,
            eventId: randomUUID(),
            phase: "completed" as const,
            result: integrityResult,
          };
          const receipt = {
            ...baseReceipt,
            outcomeSha256: workspaceEvidenceDigest(
              workspaceTerminalOutcome(
                baseReceipt as unknown as Extract<
                  WorkspaceCommandReceipt,
                  { phase: "completed" }
                >,
              ),
            ),
          } as unknown as Extract<
            WorkspaceCommandReceipt,
            { phase: "completed" }
          >;

          receipts.set(req.command.id, receipt);
          await emitWorkspaceTerminalEvent(receipt);
        },
        async sendRetainedWorkspaceCommand(req) {
          const target = { kind: "workspace" as const, handle, generation };

          if (req.command.kind === "workspace.preserve") {
            preserveSendCount += 1;
            const preservePayload = req.payload as { quiescenceId: string };
            const requestSha256 = workspaceCommandRequestDigest(req, {
              operationId: "stageCPreserve",
              target,
            });
            const preserveWithoutProof = {
              handle,
              generation,
              claimId: req.owner.claimId,
              fence: req.owner.fence,
              quiescenceId: preservePayload.quiescenceId,
              dispositionId: req.command.id,
              disposition: "empty_verified" as const,
              empty: true as const,
            };
            const baseReceipt = {
              commandId: req.command.id,
              requestSha256,
              operationId: "stageCPreserve" as const,
              target,
              owner: req.owner,
              streamId,
              eventId: randomUUID(),
              phase: "completed" as const,
              result: {
                ...preserveWithoutProof,
                proof: workspaceEvidenceDigest(preserveWithoutProof),
              },
            };
            const receipt = {
              ...baseReceipt,
              outcomeSha256: workspaceEvidenceDigest(
                workspaceTerminalOutcome(
                  baseReceipt as unknown as Extract<
                    WorkspaceCommandReceipt,
                    { phase: "completed" }
                  >,
                ),
              ),
            } as unknown as Extract<
              WorkspaceCommandReceipt,
              { phase: "completed" }
            >;

            receipts.set(req.command.id, receipt);
            if (dropNextPreserveReply) {
              dropNextPreserveReply = false;
              throw new MaisterError(
                "EXECUTOR_UNAVAILABLE",
                "Dropped preserve ACK",
                {
                  details: { transport: UNKNOWN_OUTCOME_DETAIL },
                },
              );
            }
            await emitWorkspaceTerminalEvent(receipt);

            return;
          }
          if (req.command.kind === "workspace.release") {
            releaseSendCount += 1;
            const releasePayload = req.payload as {
              quiescenceId: string;
              dispositionId: string;
              proof: string;
            };
            const requestSha256 = workspaceCommandRequestDigest(req, {
              operationId: "stageCRelease",
              target,
            });
            const baseReceipt = {
              commandId: req.command.id,
              requestSha256,
              operationId: "stageCRelease" as const,
              target,
              owner: req.owner,
              streamId,
              eventId: randomUUID(),
              phase: "completed" as const,
              result: {
                handle,
                generation,
                claimId: req.owner.claimId,
                fence: req.owner.fence,
                quiescenceId: releasePayload.quiescenceId,
                dispositionId: releasePayload.dispositionId,
                disposition: "empty_verified" as const,
                proof: releasePayload.proof,
                removed: true as const,
                gitRegistration: "never_registered" as const,
              },
            };
            const receipt = {
              ...baseReceipt,
              outcomeSha256: workspaceEvidenceDigest(
                workspaceTerminalOutcome(
                  baseReceipt as unknown as Extract<
                    WorkspaceCommandReceipt,
                    { phase: "completed" }
                  >,
                ),
              ),
            } as unknown as Extract<
              WorkspaceCommandReceipt,
              { phase: "completed" }
            >;

            receipts.set(req.command.id, receipt);
            if (dropNextReleaseReply) {
              dropNextReleaseReply = false;
              throw new MaisterError(
                "EXECUTOR_UNAVAILABLE",
                "Dropped release ACK",
                {
                  details: { transport: UNKNOWN_OUTCOME_DETAIL },
                },
              );
            }
            await emitWorkspaceTerminalEvent(receipt);
          }
        },
        async getWorkspaceCommandReceipt(commandId) {
          const receipt = receipts.get(commandId) ?? null;

          if (receipt && receipt.phase === "completed") {
            await emitWorkspaceTerminalEvent(receipt);
          }

          return receipt;
        },
      };

      const replica1Hosts = createExecutionHosts({
        db,
        transport: cleanupTransport,
      });
      const replica2Hosts = createExecutionHosts({
        db,
        transport: cleanupTransport,
      });

      const [hostRow] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, host.id));
      const [wsHostUpdated] = await db
        .update(executionHosts)
        .set({
          capabilities: {
            ...hostRow.capabilities,
            workspaceProtocol: [1],
          },
        })
        .where(eq(executionHosts.id, host.id))
        .returning();

      primeResolverForTests(wsHostUpdated);

      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", `http://127.0.0.1:${receiptPort}`);
      const projectionWorker = startProjectionWorker({
        db,
        projectors: canonicalProjectors,
      });

      resources.defer(() => projectionWorker.stop());

      return {
        runId,
        wsId,
        now,
        cleanupTransport,
        replica1Hosts,
        replica2Hosts,
        getPreserveSendCount: () => preserveSendCount,
        getReleaseSendCount: () => releaseSendCount,
      };
    }

    type CleanupHarness = Awaited<ReturnType<typeof createCleanupHarness>>;

    async function runInterruptedPreservePhase(h: CleanupHarness) {
      // Pass 1: interrupted during workspace.preserve -> deferred, 0 workspace.release, workspace not removed
      await expect(
        disposeOperationalRun(h.runId, {
          db,
          hosts: h.replica1Hosts,
          transport: h.cleanupTransport,
          now: h.now,
        }),
      ).resolves.toBe("deferred");

      const [wsAfterPreserveDrop] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, h.wsId));

      expect(wsAfterPreserveDrop.removedAt).toBeNull();
      expect(h.getPreserveSendCount()).toBe(1);
      expect(h.getReleaseSendCount()).toBe(0);

      // Expire cleanup lease to simulate worker 1 loss and let replica 2 resume the same preserve claim
      const [wsExpiredPreserve] = await db
        .update(workspaces)
        .set({
          lifecycleOperationLeaseExpiresAt: new Date(h.now.getTime() - 1_000),
        })
        .where(eq(workspaces.id, h.wsId))
        .returning();
      const resumable = await findResumableOperationalPreserveClaim(
        db,
        wsExpiredPreserve,
      );

      expect(resumable).not.toBeNull();

      const [runAfterPass1] = await db
        .select({ cleanup: runs.operationalCleanup })
        .from(runs)
        .where(eq(runs.id, h.runId));

      expect(runAfterPass1.cleanup?.state).toBe("retry");
      const pass2Due = new Date(runAfterPass1.cleanup!.dueAt!);

      // Replica 2's recovery sweep reconciles orphaned preserve receipt without re-sending preserve
      const pass2RecoveryAt = new Date(pass2Due.getTime() + 60_000);
      const rec1 = await recoverExecutionCommands({
        db,
        transport: h.cleanupTransport,
        graceMs: 0,
        now: () => pass2RecoveryAt,
      });

      expect(rec1.errors).toEqual([]);
      expect(h.getPreserveSendCount()).toBe(1);

      return pass2Due;
    }

    it("defers interrupted workspace.preserve without emitting release and reconciles the preserved receipt", async () => {
      const h = await createCleanupHarness();

      await runInterruptedPreservePhase(h);
    }, 120_000);

    it("reuses settled preserve receipt, defers interrupted workspace.release, and settles Pass 3 cleanly", async () => {
      const h = await createCleanupHarness();

      const pass2Due = await runInterruptedPreservePhase(h);

      // Pass 2 (replica 2): reuses settled preserve receipt without re-sending preserve, then interrupted on release
      await expect(
        disposeOperationalRun(h.runId, {
          db,
          hosts: h.replica2Hosts,
          transport: h.cleanupTransport,
          now: pass2Due,
        }),
      ).resolves.toBe("deferred");

      expect(h.getPreserveSendCount()).toBe(1);
      expect(h.getReleaseSendCount()).toBe(1);
      const [wsAfterReleaseDrop] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, h.wsId));

      expect(wsAfterReleaseDrop.removedAt).toBeNull();

      // Replica 2 expires lease, reconciles orphaned release receipt, and settles Pass 3 cleanly
      await db
        .update(workspaces)
        .set({
          lifecycleOperationLeaseExpiresAt: new Date(h.now.getTime() - 1_000),
        })
        .where(eq(workspaces.id, h.wsId));
      const [runAfterPass2] = await db
        .select({ cleanup: runs.operationalCleanup })
        .from(runs)
        .where(eq(runs.id, h.runId));
      const pass3Due = new Date(runAfterPass2.cleanup!.dueAt!);
      const pass3RecoveryAt = new Date(pass3Due.getTime() + 60_000);
      const rec2 = await recoverExecutionCommands({
        db,
        transport: h.cleanupTransport,
        graceMs: 0,
        now: () => pass3RecoveryAt,
      });

      expect(rec2.errors).toEqual([]);
      expect(h.getReleaseSendCount()).toBe(1);

      await expect(
        disposeOperationalRun(h.runId, {
          db,
          hosts: h.replica2Hosts,
          transport: h.cleanupTransport,
          now: pass3Due,
        }),
      ).resolves.toBe("released");

      expect(h.getPreserveSendCount()).toBe(1);
      expect(h.getReleaseSendCount()).toBe(1);
      const cleanupCmds = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, h.runId));

      expect(
        cleanupCmds.filter(({ kind }) => kind === "workspace.preserve"),
      ).toHaveLength(1);
      expect(
        cleanupCmds.filter(({ kind }) => kind === "workspace.release"),
      ).toHaveLength(1);
      const [wsFinal] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, h.wsId));
      const [resourceFinal] = await db
        .select()
        .from(operationalWorkspaceResources)
        .where(eq(operationalWorkspaceResources.runId, h.runId));

      expect(wsFinal.removedAt).toBeInstanceOf(Date);
      expect(resourceFinal.removedAt).toBeInstanceOf(Date);
    }, 120_000);
  });

  it("handles outbox event pressure and watermark backpressure under mid-batch stream interruption without gaps or duplicate transitions", async () => {
    vi.stubEnv("MAISTER_EVENT_INGEST_BATCH_ROWS", "25");
    const root = await ownedTempDirectory(resources, "iso-matrix-outbox-");
    const { host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const sessionId = randomUUID();
    const executionId = randomUUID();
    const streamId = randomUUID();
    let createEnvelope:
      Parameters<ExecutionHostTransport["createSession"]>[0] | null = null;

    const replica1 = await createExecutionHosts({
      db,
      transport: {
        ...fake.transport,
        createSession: async (envelope) => {
          createEnvelope = envelope;
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Dropped create ACK", {
            details: { transport: UNKNOWN_OUTCOME_DETAIL },
          });
        },
      },
    }).forAssignment(assignment);

    await expect(
      replica1.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({ details: { reason: "session_create_pending" } });

    const [cmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, assignment.runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    const applied = makeIsolationApplied(
      createEnvelope!,
      sessionId,
      executionId,
    );
    const totalEvents = 120;
    const outbox: RuntimeEventWireEnvelope[] = Array.from(
      { length: totalEvents },
      (_, seq) => {
        if (seq === 10) {
          return {
            envelopeVersion: 1,
            eventId: randomUUID(),
            hostKey: host.hostKey,
            hostBootId: bootId,
            streamId,
            sequence: String(seq),
            runId: assignment.runId,
            assignmentId: assignment.id,
            assignmentEpoch: assignment.epoch,
            hostSessionId: sessionId,
            eventType: "session.created",
            occurredAt: new Date(cmd.createdAt.getTime() + seq).toISOString(),
            payloadSchema: "maister.session.created.v2",
            payload: {
              createdByCommandId: cmd.id,
              adapter: "codex",
              sessionName: "default",
              acpSessionId: "acp-pressure",
              steeringSupported: true,
              isolationApplied: applied,
            },
          };
        }

        return {
          envelopeVersion: 1,
          eventId: randomUUID(),
          hostKey: host.hostKey,
          hostBootId: bootId,
          streamId,
          sequence: String(seq),
          runId: assignment.runId,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          hostSessionId: sessionId,
          eventType: "session.update",
          occurredAt: new Date(cmd.createdAt.getTime() + seq).toISOString(),
          payloadSchema: "maister.session.update.v1",
          payload: { update: { seq } },
        };
      },
    );

    const ackedThrough: string[] = [];
    let failOnStream = true;
    const streamTransport: RuntimeEventConsumerTransport = {
      async *streamRuntimeEvents(opts) {
        const start = opts?.afterSequence ? Number(opts.afterSequence) + 1 : 0;

        for (let idx = start; idx < outbox.length; idx += 1) {
          if (failOnStream && idx === 62) {
            failOnStream = false;
            throw new MaisterError(
              "EXECUTOR_UNAVAILABLE",
              "Mid-batch stream cut",
            );
          }
          yield outbox[idx];
        }
      },
      async acknowledgeRuntimeEvents(input) {
        ackedThrough.push(input.throughSequence);

        return {
          streamId: input.streamId,
          acknowledgedThrough: input.throughSequence,
        };
      },
    };

    // Pass 1 fails mid-batch 3 (after committing batches 0..24 and 25..49)
    await expect(
      consumeRuntimeEventStreamOnce({
        db,
        executionHostId: host.id,
        transport: streamTransport,
        owner: "consumer-1",
      }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    // Release consumer-1's claim expiry so consumer-2 takes over immediately after interruption
    await db
      .update(executionEventStreams)
      .set({ claimExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(executionEventStreams.executionHostId, host.id));

    const projectionWorker = startProjectionWorker({
      db,
      projectors: canonicalProjectors,
    });

    try {
      const pass2 = await consumeRuntimeEventStreamOnce({
        db,
        executionHostId: host.id,
        transport: streamTransport,
        owner: "consumer-2",
        maxEvents: totalEvents,
      });

      expect(pass2.reconnectRequired).toBe(false);

      const [stream] = await db
        .select()
        .from(executionEventStreams)
        .where(eq(executionEventStreams.executionHostId, host.id));

      expect(stream.lastContiguousSequence).toBe(BigInt(totalEvents - 1));
      expect(stream.lastAckConfirmedSequence).toBe(BigInt(totalEvents - 1));

      const ingested = await db
        .select({ seq: executionEvents.hostSequence })
        .from(executionEvents)
        .where(eq(executionEvents.eventStreamId, stream.id))
        .orderBy(asc(executionEvents.hostSequence));

      expect(ingested.map((r) => Number(r.seq))).toEqual(
        Array.from({ length: totalEvents }, (_, i) => i),
      );
      expect(Number(ackedThrough.at(-1))).toBe(totalEvents - 1);

      await expect
        .poll(
          async () => {
            const [inc] = await db
              .select()
              .from(runSessionIncarnations)
              .where(eq(runSessionIncarnations.runId, assignment.runId));
            const [binding] = await db
              .select()
              .from(executionIsolationBindings)
              .where(eq(executionIsolationBindings.runId, assignment.runId));

            return inc?.state === "active" && binding?.state === "applied"
              ? { inc, binding }
              : null;
          },
          { timeout: 10_000, interval: 100 },
        )
        .not.toBeNull();
    } finally {
      await projectionWorker.stop();
    }
  });

  describe("DB lock contention, cancel-vs-retry race, mid-flight authority revocation, and recovery-worker loss", () => {
    const seedSiblingRunFor = async (
      primarySeed: Awaited<ReturnType<typeof seedOwnedCreate>>,
      num: number,
    ) => {
      const siblingTaskId = randomUUID();

      await insertExistingTask(database.db, {
        id: siblingTaskId,
        projectId: primarySeed.fixture.projectId,
        number: num,
        attemptNumber: 1,
        title: `Sibling task ${num}`,
        prompt: "Edit the assigned file.",
        qualificationMode: "required",
      });
      const sibFixture = {
        ...primarySeed.fixture,
        taskId: siblingTaskId,
        preview: () =>
          taskLaunchPolicyNeutralPreview(
            db,
            siblingTaskId,
            primarySeed.fixture.selection,
          ),
      };
      const captured = await sibFixture.preview();
      const settings = await resolveAgentTaskLaunchSettings(
        db,
        captured.task,
        captured.project,
        sibFixture.selection,
      );
      const effective = await resolveEffectiveAgentDefinition(
        { agentId: sibFixture.agentId, projectId: sibFixture.projectId },
        db,
      );
      const sibHost = primarySeed.host;
      const sibBaseCommit = primarySeed.baseCommit;
      const sibIntentId = randomUUID();
      const sibRunId = randomUUID();
      const requestedAt = new Date();
      const sourceRevision =
        captured.project.executionHostSourceRevision.toString();
      const witness = taskIsolationWitness(captured.isolationCapture!);
      const ownerRecord = {
        id: sibIntentId,
        projectId: sibFixture.projectId,
        taskId: siblingTaskId,
        principalKind: "session_user",
        principalId: sibFixture.userId,
        operation: "launch",
        requestKey: sibIntentId,
        reservationLane: "ordinary",
        payloadDigest: captured.metadataToken,
      } as const;

      const initialAssignment = await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        await tx.insert(taskLaunchRequests).values({
          ...ownerRecord,
          state: "pending_source",
          stateVersion: 1n,
          policyVersion: 2,
          policyKind: "pinned",
          policyHostId: sibHost.id,
          requestedAt,
          sourceDeadline: new Date(requestedAt.getTime() + 300_000),
          isolationCaptureVersion: 1,
          requestWitness: {
            metadataToken: captured.metadataToken,
            sourceRevision,
            isolation: witness,
          },
        });
        await tx
          .update(taskLaunchRequests)
          .set({
            state: "accepted",
            stateVersion: 2n,
            sourceWitness: {
              commit: sibBaseCommit,
              hostId: sibHost.id,
              sourceRevision,
              binding: null,
            },
          })
          .where(eq(taskLaunchRequests.id, sibIntentId));
        await tx.insert(taskLaunchIntents).values({
          ...ownerRecord,
          isolationCaptureVersion: 1,
          actorUserId: sibFixture.userId,
          launchSource: "api",
          basis: { kind: "manual", userId: sibFixture.userId },
          taskRevision: captured.task.revision,
          inputRevision: captured.task.qualificationInputRevision,
          inputDigest: captured.rawMetadata,
          settingsDigest: captured.metadataToken,
          inputSnapshot: {
            version: 2,
            projectId: sibFixture.projectId,
            taskId: siblingTaskId,
            number: num,
            title: `Sibling task ${num}`,
            prompt: "Edit the assigned file.",
            statementRevision: null,
            sourceVersion: null,
            target: settings.baseBranch,
            deliveryTarget: settings.targetBranch,
            clarifications: [],
          },
          settingsSnapshot: { ...settings, baseCommit: sibBaseCommit },
          dueAt: requestedAt,
        });
        await tx
          .update(taskLaunchIntents)
          .set({
            state: "preparing",
            stateVersion: 2,
            leaseToken: randomUUID(),
            leaseExpiresAt: new Date(Date.now() + 30_000),
          })
          .where(eq(taskLaunchIntents.id, sibIntentId));
        await tx.insert(runs).values({
          id: sibRunId,
          createdByUserId: sibFixture.userId,
          projectId: sibFixture.projectId,
          taskId: siblingTaskId,
          taskLaunchIntentId: sibIntentId,
          runKind: "agent",
          agentId: sibFixture.agentId,
          agentKind: "code_delivery",
          agentWorkspace: "worktree",
          status: "Pending",
          flowVersion: "fixture",
          isolationCaptureVersion: 1,
          executionPolicy: settings.executionPolicy,
          sourceAgentId: sibFixture.agentId,
          launchedAt: requestedAt,
          activitySortAt: requestedAt,
          activityTimestampProvenance: "launch",
          agentActivitySnapshot: buildAgentActivitySnapshot(
            sibFixture.agentId,
            effective,
          ),
          taskAdmissionSnapshot: {
            version: 2,
            policyVersion: 2,
            mode: "manual",
            basis: "manual",
            intentId: sibIntentId,
            inputRevision: captured.task.qualificationInputRevision,
            evidenceTarget: settings.baseBranch,
            evidenceSha: sibBaseCommit,
            qualificationId: null,
            qualificationRevision: null,
            parent: null,
          },
        });
        await tx.insert(taskLaunchHostReservations).values({
          intentId: sibIntentId,
          runId: sibRunId,
          hostId: sibHost.id,
          pool: "agent",
          state: "provisional",
          witness: {},
        });
        await tx
          .update(taskLaunchIntents)
          .set({
            preparationIdentity: {
              version: 4,
              kind: "agent",
              workspace: "worktree",
              runId: sibRunId,
              taskAttemptNumber: 1,
              executionHostId: sibHost.id,
              parentRepoPath: null,
              worktreePath: null,
              runtimePath: null,
              branch: "fixture",
              baseCommit: sibBaseCommit,
              resourceId: workspaceEvidenceDigest([
                sibFixture.projectId,
                sibHost.id,
                sibRunId,
              ]),
              incarnationId: randomUUID(),
              inputDigest: captured.rawMetadata,
              settingsDigest: captured.metadataToken,
            },
            preparationPhase: "reserved",
          })
          .where(eq(taskLaunchIntents.id, sibIntentId));
        for (const preparationPhase of [
          "checkout_ready",
          "materializing",
          "materialized",
        ] as const) {
          await tx
            .update(taskLaunchIntents)
            .set({ preparationPhase })
            .where(eq(taskLaunchIntents.id, sibIntentId));
        }
        const minted = await mintAssignment(tx, {
          runId: sibRunId,
          hostId: sibHost.id,
          reason: "launch",
        });

        await transferTaskLaunchHostReservation(tx, minted);
        await tx
          .update(taskLaunchIntents)
          .set({
            preparationPhase: "run_bound",
            state: "run_bound",
            stateVersion: 3,
            runId: sibRunId,
            originalRunId: sibRunId,
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(eq(taskLaunchIntents.id, sibIntentId));

        return minted;
      });
      const sibAuthority = await rereadTaskAgentIsolationAuthority(db, {
        kind: "run",
        id: sibRunId,
      });
      const sibBootId = primarySeed.bootId;
      const sibStoreId = primarySeed.storeId;
      const wsId = randomUUID();
      const handle = asExecutionWorkspaceId(`ws_${wsId.replaceAll("-", "")}`);
      const [sibAssignment] = await db
        .update(executionAssignments)
        .set({ executionWorkspaceId: handle })
        .where(eq(executionAssignments.id, initialAssignment.id))
        .returning();
      const digest = workspaceEvidenceDigest([]);

      await db.insert(workspaces).values({
        id: wsId,
        runId: sibRunId,
        projectId: sibFixture.projectId,
        branch: "fixture",
        baseCommit: sibBaseCommit,
        ownershipKind: "host_owned",
        executionHostId: sibHost.id,
        preparationAssignmentId: sibAssignment.id,
        workspaceGeneration: 1,
        workspaceInputDigest: digest,
      });
      await db.insert(workspaceInputCaptures).values({
        workspaceId: wsId,
        files: [],
        contentDigest: digest,
        originUserId: sibFixture.userId,
      });
      await db
        .update(workspaces)
        .set({ executionWorkspaceId: handle })
        .where(eq(workspaces.id, wsId));
      await db.insert(executionCommands).values({
        id: randomUUID(),
        runId: sibRunId,
        executionAssignmentId: sibAssignment.id,
        executionHostId: sibHost.id,
        assignmentEpoch: sibAssignment.epoch,
        kind: "workspace.materialize",
        targetSessionId: handle,
        state: "succeeded",
        maxAttempts: 3,
        completedAt: new Date(),
        payload: { generation: 1, manifestDigest: digest, objects: [] },
        result: { generation: 1, inputGeneration: 1, manifestDigest: digest },
      });
      await db
        .update(workspaces)
        .set({ workspaceMaterializationGeneration: 1 })
        .where(eq(workspaces.id, wsId));
      await db
        .update(runs)
        .set({ status: "Running" })
        .where(eq(runs.id, sibRunId));
      const rsId = randomUUID();
      const turnId = sibAssignment.id;

      await db.insert(runSessions).values({
        id: rsId,
        runId: sibRunId,
        sessionName: "default",
        runnerId: sibFixture.runnerId,
        runnerSnapshot: sibAuthority!.runner,
      });
      await db.insert(agentTurns).values({
        id: turnId,
        runId: sibRunId,
        runSessionId: rsId,
        ordinal: 0,
        variant: "initial",
        logicalKey: "initial",
        prompt: "offline",
        state: "claimed",
        executionAssignmentId: sibAssignment.id,
        assignmentEpoch: sibAssignment.epoch,
      });
      const [wsRow] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, wsId));

      return {
        fixture: sibFixture,
        workspace: wsRow,
        baseCommit: sibBaseCommit,
        host: sibHost,
        bootId: sibBootId,
        storeId: sibStoreId,
        assignment: sibAssignment,
        owner: { variant: "agent", turnId, promptOrdinal: 0 } as const,
        payload: {
          stepId: "agent",
          sessionName: "default",
          runner: runnerSupervisorInput({ snapshot: sibAuthority!.runner }),
          executor: runnerExecutorInput(sibAuthority!.runner),
        },
      };
    };

    it("reaches a cancellable create behind a full Stop page and revisits unaddressable peers", async () => {
      const root = await ownedTempDirectory(resources, "iso-stop-page-");
      const first = await seedOwnedCreate(database, root);
      const { host, bootId, storeId } = first;
      const fake = createFakeExecutionHost({ hostKey: host.hostKey, bootId, storeId });
      const hosts = createExecutionHosts({
        db,
        transport: {
          ...fake.transport,
          async createSession() {
            throw new MaisterError("EXECUTOR_UNAVAILABLE", "Lost create response", {
              details: { transport: UNKNOWN_OUTCOME_DETAIL },
            });
          },
        },
      });

      for (let index = 1; index <= 17; index++) {
        const item = index === 1 ? first : await seedSiblingRunFor(first, index);
        const client = await hosts.forAssignment(item.assignment);

        await expect(client.createOwnedSession(item.owner, async () => item.payload))
          .rejects.toMatchObject({ details: { reason: "session_create_pending" } });
        await claimAddressedRunStop(db, item.assignment.runId, item.fixture.userId);
      }
      const [oldest] = await db.select().from(executionCommands).where(and(
        eq(executionCommands.runId, first.assignment.runId),
        eq(executionCommands.kind, "session.create"),
      ));
      const { envelope, intent } = readCreateIntent(oldest, host.hostKey);
      const admitted = intent.isolationIntent;

      if (!admitted) throw new Error("Expected a protected create");
      const hostSessionId = randomUUID();
      const receipt = {
        receiptVersion: 2, commandId: oldest.id, kind: "session.create",
        hostKey: host.hostKey, runId: oldest.runId, assignmentId: first.assignment.id,
        assignmentEpoch: first.assignment.epoch, hostSessionId: null,
        requestSchema: "maister.command.request.v2",
        requestSha256: createReceiptRequestDigest(envelope),
        receivedAt: oldest.createdAt.toISOString(),
      };
      const pending = normalizeCommandReceiptV2({
        ...receipt, phase: "accepted", httpStatus: 202, terminal: null,
        pendingCreate: { hostSessionId, storeId, bootId },
      });
      const retired = normalizeCommandReceiptV2({
        ...receipt, phase: "rejected", httpStatus: 409,
        terminal: {
          outcomeVersion: 2, status: "failed", eventId: randomUUID(),
          streamId: randomUUID(), sequence: "0", result: null,
          error: { code: "PRECONDITION", message: "Cancelled before launch",
            details: { sessionCreateQuiescence: { version: 1, process: "terminated" } } },
        },
        isolationRetirement: {
          version: 1, owner: admitted.owner, target: admitted.target,
          policyDigest: admitted.policyDigest, reason: "no_start",
          evidenceDigest: "a".repeat(64), observedAt: new Date().toISOString(),
        },
      });
      const getCommandReceipt = vi.fn(async (id: string) => {
        if (id !== oldest.id) return null;

        return fake.callsOf("deleteSession").length ? retired : pending;
      });

      setDefaultTransportForTests({ ...fake.transport, getCommandReceipt });
      resources.defer(() => setDefaultTransportForTests(null));
      const log = pino({ level: "silent" });
      const sweep = (kind: "agent" | "flow") =>
        recoverProtectedCreateStops(db, kind, async (reader, claim) => {
          if (!claim.projectId) throw new Error("Expected a project Stop");
          await assertTaskLaunchUserAuthority(
            reader, claim.projectId, claim.requestedBy, ["recoverRun"],
          );
        }, log);

      await sweep("agent");
      expect(getCommandReceipt).toHaveBeenCalledTimes(16);
      expect(fake.callsOf("deleteSession")).toHaveLength(0);
      await sweep("flow");
      await sweep("agent");
      expect(fake.callsOf("deleteSession").map((call) => call.args[0])).toEqual([hostSessionId]);
      expect(await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.commandId, oldest.id)))
        .toMatchObject([{ state: "retired", retirementKind: "no_start" }]);
      getCommandReceipt.mockClear();
      await sweep("agent");
      expect(getCommandReceipt).toHaveBeenCalledTimes(16);
      expect(getCommandReceipt).not.toHaveBeenCalledWith(oldest.id);
      expect(fake.callsOf("deleteSession")).toHaveLength(1);
    });

    it("survives DB lock contention and recovery-worker loss with zero duplicate effects", async () => {
      // 7a + 7d. DB lock contention (SKIP LOCKED / lock_timeout) + recovery-worker loss (stale claim expiry)
      const root = await ownedTempDirectory(resources, "iso-matrix-races-");
      const primarySeed = await seedOwnedCreate(database, root);
      const seeded = [
        primarySeed,
        await seedSiblingRunFor(primarySeed, 2),
        await seedSiblingRunFor(primarySeed, 3),
      ];
      const receipts = new Map<string, CommandReceipt>();
      const receiptLookups: string[] = [];
      const retirementCalls: string[] = [];

      for (const item of seeded) {
        const fake = createFakeExecutionHost({
          hostKey: item.host.hostKey,
          bootId: item.bootId,
          storeId: item.storeId,
        });
        const sid = randomUUID();
        const eid = randomUUID();
        const streamId = randomUUID();
        let env: Parameters<ExecutionHostTransport["createSession"]>[0] | null =
          null;
        const client = await createExecutionHosts({
          db,
          transport: {
            ...fake.transport,
            createSession: async (envelope) => {
              env = envelope;

              return {
                sessionId: sid,
                acpSessionId: `acp-${item.assignment.runId.slice(0, 6)}`,
                steeringSupported: true,
                isolationApplied: makeIsolationApplied(envelope, sid, eid),
              };
            },
          },
        }).forAssignment(item.assignment);

        await client.createOwnedSession(item.owner, async () => item.payload);
        // Each owner can retire only after its own create. Other launches can take arbitrarily long.
        const retiredAt = new Date();

        receipts.set(
          env!.command.id,
          makeV2CreateReceipt({
            envelope: env!,
            hostKey: item.host.hostKey,
            sessionId: sid,
            acpSessionId: `acp-${item.assignment.runId.slice(0, 6)}`,
            executionId: eid,
            streamId,
            sequence: "0",
            retired: {
              reason: "scope_empty",
              observedAt: retiredAt.toISOString(),
            },
          }),
        );
        await db
          .update(runs)
          .set({ status: "Done", endedAt: retiredAt })
          .where(eq(runs.id, item.assignment.runId));
        await db
          .update(executionIsolationBindings)
          .set({ nextRetryAt: retiredAt })
          .where(eq(executionIsolationBindings.runId, item.assignment.runId));
      }

      const now = new Date();
      const bindings = await db
        .select()
        .from(executionIsolationBindings)
        .where(
          inArray(
            executionIsolationBindings.runId,
            seeded.map((s) => s.assignment.runId),
          ),
        )
        .orderBy(asc(executionIsolationBindings.runId));

      expect(bindings).toHaveLength(3);
      const contendedTransport: ExecutionHostTransport = {
        ...createFakeExecutionHost({ hostKey: seeded[0].host.hostKey })
          .transport,
        async getCommandReceipt(commandId) {
          receiptLookups.push(commandId);

          return receipts.get(commandId) ?? null;
        },
        async retireCommand(commandId, req) {
          retirementCalls.push(commandId);

          return {
            commandId,
            requestSha256: req.expectedRequestSha256,
            phase: req.expectedPhase,
            compacted: true,
            retiredAt: new Date().toISOString(),
          };
        },
      };

      // Hold row lock on binding[0] while two competing recovery workers run concurrently
      const locked = Promise.withResolvers<void>();
      const releaseLock = Promise.withResolvers<void>();
      const locker = db.transaction(async (tx) => {
        await tx
          .select({ id: executionIsolationBindings.id })
          .from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindings[0].id))
          .for("update");
        locked.resolve();
        await releaseLock.promise;
      });

      try {
        await locked.promise;
        const recoveries = await Promise.all([
          recoverExecutionCommands({
            db,
            now: () => now,
            graceMs: 0,
            transport: contendedTransport,
          }),
          recoverExecutionCommands({
            db,
            now: () => now,
            graceMs: 0,
            transport: contendedTransport,
          }),
        ]);

        expect(recoveries.flatMap((result) => result.errors)).toEqual([]);
        expect(recoveries[0].folded + recoveries[1].folded).toBe(2);
      } finally {
        releaseLock.resolve();
        await locker;
      }

      // Bindings 1 and 2 retired exactly once each despite concurrent workers; binding 0 skipped cleanly while locked
      expect(receiptLookups.sort()).toEqual(
        [bindings[1].commandId!, bindings[2].commandId!].sort(),
      );
      const afterContention = await db
        .select()
        .from(executionIsolationBindings)
        .where(
          inArray(
            executionIsolationBindings.id,
            bindings.map((b) => b.id),
          ),
        );

      expect(afterContention.find((b) => b.id === bindings[0].id)?.state).toBe(
        "applied",
      );
      expect(afterContention.find((b) => b.id === bindings[1].id)?.state).toBe(
        "retired",
      );
      expect(afterContention.find((b) => b.id === bindings[2].id)?.state).toBe(
        "retired",
      );

      // Simulate recovery-worker 1 claiming binding[0] and dying before settling it
      const worker1Claim = await claimTerminalIsolationRetirements(db, now);

      expect(worker1Claim.receiptClaims.map((c) => c.bindingId)).toEqual([
        bindings[0].id,
      ]);
      // Worker 2 running before lease expires steals nothing
      const worker2TooEarly = await claimTerminalIsolationRetirements(
        db,
        new Date(now.getTime() + 10_000),
      );

      expect(worker2TooEarly.receiptClaims).toEqual([]);
      expect(worker2TooEarly.unavailableClaims).toEqual([]);

      // Once claim lease expires (> 60s), worker 2 reclaims and settles binding[0]
      await db
        .update(executionIsolationBindings)
        .set({ claimExpiresAt: new Date(Date.now() - 1_000) })
        .where(eq(executionIsolationBindings.id, bindings[0].id));
      await expect(
        recoverExecutionCommands({
          db,
          now: () => new Date(now.getTime() + 65_000),
          graceMs: 0,
          transport: contendedTransport,
        }),
      ).resolves.toMatchObject({ folded: 1, errors: [] });

      const [settled0] = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, bindings[0].id));

      expect(settled0).toMatchObject({
        state: "retired",
        retirementKind: "scope_empty",
      });

      // Concurrent retireEligibleCommands from two workers compacts each command at most once
      const pastGrace = new Date(
        now.getTime() + (COMMAND_REPLAY_GRACE_DAYS + 1) * DAY_MS,
      );

      for (const s of seeded) {
        await db
          .update(executionCommands)
          .set({ completedAt: now })
          .where(eq(executionCommands.runId, s.assignment.runId));
        // Clear hostStoreId check match by refreshing capabilityEvidence to original storeId
        const [h] = await db
          .select()
          .from(executionHosts)
          .where(eq(executionHosts.id, s.host.id));

        primeResolverForTests(h);
      }
      const hostsReplicaA = createExecutionHosts({
        db,
        transport: contendedTransport,
      });
      const hostsReplicaB = createExecutionHosts({
        db,
        transport: contendedTransport,
      });

      await Promise.all([
        retireEligibleCommands({ db, hosts: hostsReplicaA, now: pastGrace }),
        retireEligibleCommands({ db, hosts: hostsReplicaB, now: pastGrace }),
      ]);
      for (const cmdId of bindings.map((b) => b.commandId!)) {
        const [row] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, cmdId));

        expect(row.retiredAt).toEqual(pastGrace);
      }
    }, 180_000);

    it("survives mid-flight authority revocation and cancel-vs-retry race with locked bindings", async () => {
      // 7b + 7c. Cancel-vs-retry race & mid-flight authority revocation
      const root = await ownedTempDirectory(resources, "iso-matrix-cancel-race-");
      const primarySeed = await seedOwnedCreate(database, root);
      const cancelRace = await seedSiblingRunFor(primarySeed, 2);
      const cancelFake = createFakeExecutionHost({
        hostKey: cancelRace.host.hostKey,
        bootId: cancelRace.bootId,
        storeId: cancelRace.storeId,
      });
      const liveSessionId = randomUUID();
      const liveExecId = randomUUID();
      const deliverInput = vi.fn<typeof cancelFake.transport.deliverInput>(
        async () => {
          // Authority revoked mid-flight + unknown outcome
          await writeFile(
            cancelRace.fixture.source,
            cancelRace.fixture.definition.replace("platform_mcp: false\n", ""),
          );
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Mid-flight transport loss",
            {
              details: { transport: UNKNOWN_OUTCOME_DETAIL },
            },
          );
        },
      );
      const raceClient = await createExecutionHosts({
        db,
        transport: {
          ...cancelFake.transport,
          deliverInput,
          createSession: async (env) => ({
            sessionId: liveSessionId,
            acpSessionId: "acp-cancel-race",
            steeringSupported: true,
            isolationApplied: makeIsolationApplied(
              env,
              liveSessionId,
              liveExecId,
            ),
          }),
        },
      }).forAssignment(cancelRace.assignment);

      await raceClient.createOwnedSession(
        cancelRace.owner,
        async () => cancelRace.payload,
      );

      // Mid-flight authority revocation preserves receipt debt without unsupported retry
      const permission = {
        kind: "permission",
        action: "select",
        requestId: "req-1",
        optionId: "opt-1",
      } as const;
      const preparedInput = await db.transaction((tx) =>
        raceClient.prepareInput(tx, liveSessionId, permission),
      );

      await expect(preparedInput.deliver()).rejects.toMatchObject({
        details: {
          reason: "effect_unconfirmed",
          commandId: preparedInput.commandId,
        },
      });
      expect(deliverInput).toHaveBeenCalledTimes(1);
      const [inputRow] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, preparedInput.commandId));

      expect(inputRow).toMatchObject({
        transportState: "reconciliation_required",
      });
      expect(inputRow.attempts).toBeGreaterThanOrEqual(1);

      // Cancel-vs-retry race: Stop marks assignment while concurrent retry/follow-up attempts to execute
      await writeFile(cancelRace.fixture.source, cancelRace.fixture.definition);
      const stopClaim = await claimAddressedRunStop(
        db,
        cancelRace.assignment.runId,
        cancelRace.fixture.userId,
      );

      expect(stopClaim.alreadyStopped).toBe(false);
      await expect(
        raceClient.deliverInput(liveSessionId, permission),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
      expect(deliverInput).toHaveBeenCalledTimes(1);

      // Workspace & binding remain locked until positive retirement proof
      const [lockedBinding] = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, cancelRace.assignment.runId));

      expect(lockedBinding.state).toBe("applied");
      expect(lockedBinding.physicalRetiredAt).toBeNull();
    }, 180_000);
  });
});
