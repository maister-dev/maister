import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { commandRequestDigest } from "../../../../supervisor/src/command-receipts";

import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  hitlRequests,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { completeAgentPermissionDelivery } from "@/lib/agents/permission";
import { admitInitialAgentPrompt } from "@/lib/agents/prompt-owner";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import * as authority from "@/lib/execution-isolation/agent-authority";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { makeIsolationApplied } from "@/test-support/isolation-create-receipt";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
} from "@/test-support/pg-container";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";

let template: PostgresTestDbTemplate;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "isolation_follow_up",
  });
}, 180_000);

afterAll(() => template?.stop());

async function prepareProtectedPrompt() {
  const { database, resources } = await startIsolationDatabaseCase(template);
  const root = await ownedTempDirectory(resources, "isolation-follow-up-");
  const db: Db = database.db;

  const { fixture, host, bootId, storeId, assignment, owner, payload } =
    await seedOwnedCreate(database, root);
  const fake = createFakeExecutionHost({
    hostKey: host.hostKey,
    bootId,
    storeId,
  });
  const sessionId = randomUUID();
  const executionId = randomUUID();
  const createSession = vi.fn<typeof fake.transport.createSession>(
    async (request) => {
      return {
        sessionId,
        acpSessionId: "fixture-acp",
        steeringSupported: true,
        isolationApplied: makeIsolationApplied(request, sessionId, executionId),
      };
    },
  );
  const startPrompt = vi.fn<typeof fake.transport.startPrompt>(
    async (_sessionId, request) => ({
      commandId: request.command.id,
      state: "accepted",
    }),
  );
  const deliverInput = vi.fn<typeof fake.transport.deliverInput>(async () => ({
    ok: true,
    replayed: false,
  }));
  const steer = vi.fn<typeof fake.transport.steer>(
    async (_sessionId, request) => ({
      outcome: "injected",
      parentCommandId: request.payload.parentCommandId,
      latencyMs: 0,
      replayed: false,
    }),
  );
  const hosts = createExecutionHosts({
    db,
    transport: {
      ...fake.transport,
      startPrompt,
      deliverInput,
      steer,
      createSession,
    },
  });

  const client = await hosts.forAssignment(assignment);

  await client.createOwnedSession(owner, async () => payload);
  const [create] = createSession.mock.calls[0];
  const expectedBinding = {
    version: 1,
    createCommandId: create.command.id,
    executionId,
    policyDigest: create.payload.isolationIntent!.policyDigest,
  };
  const admitOwner = (tx: Db) => admitInitialAgentPrompt(tx, client, sessionId);

  // Policy edits affect future launches. This binding keeps its accepted policy.
  await db
    .update(projects)
    .set({ isolationRevision: 2n, isolationPolicy: null })
    .where(eq(projects.id, fixture.projectId));
  const prompt = { stepId: "s1", prompt: "protected follow-up" };

  return {
    db,
    fixture,
    host,
    bootId,
    assignment,
    client,
    hosts,
    sessionId,
    expectedBinding,
    startPrompt,
    steer,
    deliverInput,
    admitOwner,
    prompt,
  };
}

it("IT-EDGE-ISO-15 refuses a prompt if Stop commits while recovering package authority", async () => {
  const {
    db,
    fixture,
    assignment,
    client,
    sessionId,
    startPrompt,
    admitOwner,
    prompt,
  } = await prepareProtectedPrompt();
  const read = authority.rereadTaskAgentIsolationAuthority;
  const barrier = vi
    .spyOn(authority, "rereadTaskAgentIsolationAuthority")
    .mockImplementationOnce(async (...args) => {
      const current = await read(...args);

      await claimAddressedRunStop(db, assignment.runId, fixture.userId);

      return current;
    });

  try {
    await expect(
      client.prompt(sessionId, prompt, { admitOwner }),
    ).rejects.toMatchObject({
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    });
    const [stopped] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, assignment.id));

    expect(stopped.addressedStopRequestedAt).toBeInstanceOf(Date);
    expect(startPrompt).not.toHaveBeenCalled();
  } finally {
    barrier.mockRestore();
    resetResolverForTests();
  }
}, 180_000);

it("IT-EDGE-ISO-15 rechecks the retained authority and host before each protected follow-up", async () => {
  const {
    db,
    fixture,
    host,
    bootId,
    assignment,
    client,
    hosts,
    sessionId,
    expectedBinding,
    startPrompt,
    steer,
    deliverInput,
    admitOwner,
    prompt,
  } = await prepareProtectedPrompt();
  const assignmentId = assignment.id;
  const handle = assignment.executionWorkspaceId;

  try {
    const promptHandle = await client.prompt(sessionId, prompt, { admitOwner });
    const promptSent = startPrompt.mock.calls[0][1];

    expect(promptSent.payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    const readEffect = async (id: string) =>
      (
        await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, id))
      )[0];
    const promptRow = await readEffect(promptHandle.commandId);

    expect(promptRow.requestSha256).toBe(
      commandRequestDigest(promptSent, sessionId),
    );
    expect(promptRow.payload).not.toHaveProperty("isolationBinding");
    await expect(
      client.prompt(sessionId, prompt, { admitOwner }),
    ).resolves.toEqual(promptHandle);
    expect(startPrompt).toHaveBeenCalledTimes(1);

    const preparedSteer = await db.transaction((tx) =>
      client.prepareSteer(tx, sessionId, {
        parentCommandId: promptHandle.commandId,
        contentBlocks: [{ type: "text", text: "steer the fixture" }],
      }),
    );

    await preparedSteer.deliver();
    expect(steer.mock.calls[0][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    expect(
      (await readEffect(preparedSteer.commandId)).payload,
    ).not.toHaveProperty("isolationBinding");

    const permission = {
      kind: "permission",
      action: "select",
      requestId: "request",
      optionId: "option",
    } as const;
    const prepared = await db.transaction((tx) =>
      client.prepareInput(tx, sessionId, permission),
    );
    const reopened = await hosts.forAssignment(assignment);
    const replay = await db.transaction((tx) =>
      reopened.reattachPermissionInput(
        tx,
        prepared.commandId,
        sessionId,
        permission,
      ),
    );

    await replay.deliver();
    expect(deliverInput.mock.calls[0][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    const inputRow = await readEffect(prepared.commandId);

    expect(inputRow.payload).not.toHaveProperty("isolationBinding");
    expect(inputRow.payload.isolationRequestDigest).toBe(
      commandRequestDigest(deliverInput.mock.calls[0][1], sessionId),
    );

    // R4-04: completeAgentPermissionDelivery must accept a protected session.input
    // whose persisted payload includes `isolationRequestDigest` alongside the clean
    // permission fields frozen in `hitl_requests.response._delivery.payload`.
    const [incarnationRow] = await db
      .select()
      .from(runSessionIncarnations)
      .where(eq(runSessionIncarnations.hostSessionId, sessionId));
    const ownerRef = promptRow.ownerRef as {
      turnId: string;
      promptOrdinal: number;
      runSessionId: string;
    };

    await db
      .update(runSessions)
      .set({ hostSessionId: sessionId })
      .where(eq(runSessions.id, ownerRef.runSessionId));
    await db
      .update(agentTurns)
      .set({
        state: "dispatched",
        commandId: promptRow.id,
        incarnationId: incarnationRow!.id,
      })
      .where(eq(agentTurns.id, ownerRef.turnId));

    const hitlId = randomUUID();
    const permissionSource = {
      requestId: permission.requestId,
      supervisorSessionId: sessionId,
      options: [{ optionId: permission.optionId }],
      agentPrompt: {
        version: 1 as const,
        commandId: promptRow.id,
        turnId: ownerRef.turnId,
        promptOrdinal: ownerRef.promptOrdinal,
        assignmentId: assignment.id,
        incarnationId: incarnationRow!.id,
      },
    };

    await db.insert(hitlRequests).values({
      id: hitlId,
      runId: assignment.runId,
      stepId: "s1",
      kind: "permission",
      prompt: "Approve protected action",
      schema: permissionSource,
      response: {
        optionId: permission.optionId,
        _delivery: {
          commandId: prepared.commandId,
          hostSessionId: sessionId,
          payload: permission,
        },
      },
      deliveryCommandId: prepared.commandId,
      respondedAt: new Date(),
    });
    await db
      .update(runs)
      .set({ status: "NeedsInput" })
      .where(eq(runs.id, assignment.runId));
    await db.transaction((tx) =>
      completeAgentPermissionDelivery(
        tx as unknown as Db,
        hitlId,
        prepared.commandId,
      ),
    );
    const [ackedHitl] = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, hitlId));

    expect(
      (ackedHitl?.response as Record<string, unknown>)?._audit,
    ).toMatchObject({
      deliveryCommandId: prepared.commandId,
      requestId: permission.requestId,
    });

    // R4-08: switching platform_runtime_settings to 'drain' must STILL permit
    // protected follow-up permission delivery on an already-admitted Run.
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "drain" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    try {
      const drainPerm = {
        kind: "permission",
        action: "select",
        requestId: "request-drain",
        optionId: "option-drain",
      } as const;
      const drainPrepared = await db.transaction((tx) =>
        reopened.prepareInput(tx, sessionId, drainPerm),
      );

      await drainPrepared.deliver();
      expect(deliverInput).toHaveBeenCalledTimes(2);
    } finally {
      await db
        .update(platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));
    }

    await expect(
      reopened.deliverInput(randomUUID(), permission),
    ).rejects.toMatchObject({
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    });
    const changed = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );
    const changedRow = await readEffect(changed.commandId);

    await db
      .update(executionCommands)
      .set({
        payload: {
          ...changedRow.payload,
          isolationRequestDigest: "e".repeat(64),
        },
      })
      .where(eq(executionCommands.id, changed.commandId));
    await expect(
      db.transaction((tx) =>
        reopened.reattachPermissionInput(
          tx,
          changed.commandId,
          sessionId,
          permission,
        ),
      ),
    ).rejects.toMatchObject({
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    });
    expect(await readEffect(changed.commandId)).toMatchObject({
      state: "queued",
      attempts: 0,
    });

    const otherWorkspace = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );

    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: otherWorkspace })
      .where(eq(executionAssignments.id, assignmentId));
    try {
      await expect(
        reopened.deliverInput(sessionId, permission),
      ).rejects.toMatchObject({
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
    } finally {
      await db
        .update(executionAssignments)
        .set({ executionWorkspaceId: handle })
        .where(eq(executionAssignments.id, assignmentId));
    }

    const waiting = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );

    await db
      .update(executionHosts)
      .set({ lastBootId: randomUUID() })
      .where(eq(executionHosts.id, host.id));
    try {
      await expect(waiting.deliver()).rejects.toMatchObject({
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
      expect(deliverInput).toHaveBeenCalledTimes(2);
    } finally {
      await db
        .update(executionHosts)
        .set({ lastBootId: bootId })
        .where(eq(executionHosts.id, host.id));
    }

    const unavailable = {
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    };
    const withheld = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );

    await writeFile(
      fixture.source,
      fixture.definition.replace(
        "Edit the assigned workspace.",
        "Edit another file.",
      ),
    );
    await expect(withheld.deliver()).rejects.toMatchObject(unavailable);
    await writeFile(fixture.source, fixture.definition);
    const revoked = await db.transaction((tx) =>
      reopened.prepareSteer(tx, sessionId, {
        parentCommandId: promptHandle.commandId,
        contentBlocks: [{ type: "text", text: "withheld" }],
      }),
    );

    await db
      .update(platformAcpRunners)
      .set({ enabled: false })
      .where(eq(platformAcpRunners.id, fixture.runnerId));
    await expect(revoked.deliver()).rejects.toMatchObject(unavailable);
    expect(steer).toHaveBeenCalledTimes(1);
    await db
      .update(platformAcpRunners)
      .set({ enabled: true })
      .where(eq(platformAcpRunners.id, fixture.runnerId));

    const { capabilities } = client.host;
    const readiness = capabilities.directProjectRunners;
    const capability = capabilities.isolation;

    if (
      !readiness ||
      typeof readiness !== "object" ||
      !capability ||
      typeof capability !== "object"
    )
      throw new Error("Missing host fixture");
    for (const stale of [
      {
        directProjectRunners: {
          ...readiness,
          checkedAt: new Date(0).toISOString(),
        },
      },
      { isolation: { ...capability, driverVersion: "2" } },
    ]) {
      await db
        .update(executionHosts)
        .set({ capabilities: { ...capabilities, ...stale } })
        .where(eq(executionHosts.id, host.id));
      await expect(
        reopened.deliverInput(sessionId, permission),
      ).rejects.toMatchObject(unavailable);
    }
    await db
      .update(executionHosts)
      .set({ capabilities })
      .where(eq(executionHosts.id, host.id));
    expect(deliverInput).toHaveBeenCalledTimes(2);

    // The first send is uncertain. Revocation blocks the resend, preserving the receipt debt.
    const retry = await db.transaction((tx) =>
      reopened.prepareInput(tx, sessionId, permission),
    );

    deliverInput.mockImplementationOnce(async () => {
      await writeFile(
        fixture.source,
        fixture.definition.replace("platform_mcp: false\n", ""),
      );
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "Receipt unavailable", {
        details: { transport: "unknown_outcome" },
      });
    });
    await expect(retry.deliver()).rejects.toMatchObject({
      details: { reason: "effect_unconfirmed", commandId: retry.commandId },
    });
    expect(deliverInput).toHaveBeenCalledTimes(3);
    expect(await readEffect(retry.commandId)).toMatchObject({
      attempts: 2,
      transportState: "reconciliation_required",
    });
  } finally {
    resetResolverForTests();
  }
}, 180_000);

it("IT-EDGE-ISO-15 binds, validates, and retries session.checkpoint isolationBinding including retained teardown and higher-epoch idempotency", async () => {
  const { database, resources } = await startIsolationDatabaseCase(template);
  const root = await ownedTempDirectory(resources, "isolation-checkpoint-");
  const db: Db = database.db;

  try {
    const { fixture, host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const sessionId = randomUUID();
    const executionId = randomUUID();
    const createSession = vi.fn<typeof fake.transport.createSession>(
      async (request) => {
        return {
          sessionId,
          acpSessionId: "fixture-acp",
          steeringSupported: true,
          isolationApplied: makeIsolationApplied(request, sessionId, executionId),
        };
      },
    );
    const checkpointSession = vi.fn<typeof fake.transport.checkpointSession>(
      async (id) => ({
        alreadyCheckpointed: false,
        sessionId: id,
        monotonicId: 1,
      }),
    );
    const hosts = createExecutionHosts({
      db,
      transport: {
        ...fake.transport,
        createSession,
        checkpointSession,
      },
    });
    const client = await hosts.forAssignment(assignment);

    await client.createOwnedSession(owner, async () => payload);
    const [create] = createSession.mock.calls[0];
    const expectedBinding = {
      version: 1,
      createCommandId: create.command.id,
      executionId,
      policyDigest: create.payload.isolationIntent!.policyDigest,
    };
    const readEffect = async (id: string) =>
      (
        await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, id))
      )[0];

    // Losing the caller's lease after issuance rolls back even the queued command.
    const leaseLost = new MaisterError("CONFLICT", "Checkpoint owner changed");
    const admitCheckpoint = vi.fn(async (_tx: Db) => {});
    let issuedId: string | undefined;

    await expect(
      client.checkpoint(sessionId, {
        assertCommit: admitCheckpoint,
        onIssued: async (tx, commandId) => {
          expect(admitCheckpoint.mock.calls[0]?.[0]).toBe(tx);
          issuedId = commandId;
          throw leaseLost;
        },
      }),
    ).rejects.toBe(leaseLost);
    expect(issuedId).toBeDefined();
    expect(await readEffect(issuedId!)).toBeUndefined();
    expect(checkpointSession).not.toHaveBeenCalled();

    // 1. Live checkpoint attaches isolationBinding, stores digest only, and validates before send.
    await expect(client.checkpoint(sessionId)).resolves.toMatchObject({
      alreadyCheckpointed: false,
      sessionId,
    });
    expect(checkpointSession).toHaveBeenCalledTimes(1);
    expect(checkpointSession.mock.calls[0][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    const [checkpointRow] = (
      await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, assignment.runId))
    ).filter((row) => row.kind === "session.checkpoint");

    expect(checkpointRow.payload).not.toHaveProperty("isolationBinding");
    expect(checkpointRow.payload.isolationRequestDigest).toBe(
      commandRequestDigest(checkpointSession.mock.calls[0][1], sessionId),
    );

    // 2. Live checkpoint refuses target drift before calling transport.checkpointSession.
    await db
      .update(executionHosts)
      .set({ lastBootId: randomUUID() })
      .where(eq(executionHosts.id, host.id));
    try {
      await expect(client.checkpoint(sessionId)).rejects.toMatchObject({
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
      expect(checkpointSession).toHaveBeenCalledTimes(1);
    } finally {
      await db
        .update(executionHosts)
        .set({ lastBootId: bootId })
        .where(eq(executionHosts.id, host.id));
    }

    // 3. prepareQuestionCheckpoint retry preserves isolationBinding without failing assertFollowUpRequestDigest.
    const preparedQuestion = await db.transaction((tx) =>
      client.prepareQuestionCheckpoint(tx, sessionId, null),
    );
    const preparedRow = await readEffect(preparedQuestion.commandId);

    expect(preparedRow.payload).not.toHaveProperty("isolationBinding");
    expect(preparedRow.payload.isolationRequestDigest).toEqual(
      expect.stringMatching(/^[a-f0-9]{64}$/),
    );

    // Simulate a crash before wire send while delivering, then retry via prepareQuestionCheckpoint(tx, sessionId, commandId).
    await db
      .update(executionCommands)
      .set({
        state: "delivering",
        attempts: 1,
        transportState: "not_sent",
        lastError: { details: { transport: "not_sent" } },
      })
      .where(eq(executionCommands.id, preparedQuestion.commandId));

    const retriedQuestion = await db.transaction((tx) =>
      client.prepareQuestionCheckpoint(
        tx,
        sessionId,
        preparedQuestion.commandId,
      ),
    );

    // Verify retry invokes assertFollowUpIsolation before transport.checkpointSession on live target drift.
    await db
      .update(executionHosts)
      .set({ lastBootId: randomUUID() })
      .where(eq(executionHosts.id, host.id));
    try {
      await expect(retriedQuestion.deliver()).rejects.toMatchObject({
        details: { reason: "isolation_unavailable", transport: "not_sent" },
      });
      expect(checkpointSession).toHaveBeenCalledTimes(1);
    } finally {
      await db
        .update(executionHosts)
        .set({ lastBootId: bootId })
        .where(eq(executionHosts.id, host.id));
    }

    // Reset to queued and retry cleanly.
    await db
      .update(executionCommands)
      .set({
        state: "queued",
        attempts: 0,
        completedAt: null,
        lastError: null,
        transportState: "not_sent",
      })
      .where(eq(executionCommands.id, preparedQuestion.commandId));
    const retriedClean = await db.transaction((tx) =>
      client.prepareQuestionCheckpoint(
        tx,
        sessionId,
        preparedQuestion.commandId,
      ),
    );

    await retriedClean.deliver();
    expect(checkpointSession).toHaveBeenCalledTimes(2);
    expect(checkpointSession.mock.calls[1][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });

    // 4. Retained-teardown checkpoints: expired-lease teardown on applied binding, then addressedStopRequestedAt !== null.
    const [appliedBinding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, create.command.id));

    const expiredNow = vi
      .spyOn(Date, "now")
      .mockReturnValue(
        Date.parse(appliedBinding.isolationIntent!.expiresAt) + 10_000,
      );

    try {
      await expect(client.checkpoint(sessionId)).resolves.toMatchObject({
        sessionId,
      });
    } finally {
      expiredNow.mockRestore();
    }
    expect(checkpointSession).toHaveBeenCalledTimes(3);
    expect(checkpointSession.mock.calls[2][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });

    await db
      .update(executionAssignments)
      .set({
        addressedStopRequestedAt: new Date(),
        addressedStopRequestedBy: fixture.userId,
      })
      .where(eq(executionAssignments.id, assignment.id));
    await expect(client.checkpoint(sessionId)).resolves.toMatchObject({
      sessionId,
    });
    expect(checkpointSession).toHaveBeenCalledTimes(4);
    expect(checkpointSession.mock.calls[3][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });

    // Also test prepared retry across addressedStopRequestedAt transition.
    const stopPrepared = await db.transaction((tx) =>
      client.prepareQuestionCheckpoint(tx, sessionId, null),
    );
    const stopRetried = await db.transaction((tx) =>
      client.prepareQuestionCheckpoint(tx, sessionId, stopPrepared.commandId),
    );

    await stopRetried.deliver();
    expect(checkpointSession).toHaveBeenCalledTimes(5);
    expect(checkpointSession.mock.calls[4][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });

    // 5. Idempotent higher-epoch alreadyCheckpointed: true checkpoint.
    await db
      .update(runSessionIncarnations)
      .set({ state: "exited" })
      .where(eq(runSessionIncarnations.hostSessionId, sessionId));
    await db
      .update(executionIsolationBindings)
      .set({
        state: "retired",
        holdReason: null,
        retirementKind: "scope_empty",
        retirementDigest: "b".repeat(64),
        physicalRetiredAt: new Date(),
        nextRetryAt: null,
      })
      .where(eq(executionIsolationBindings.id, appliedBinding.id));
    const epoch2 = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId: assignment.runId,
        hostId: host.id,
        reason: "resume",
      }),
    );

    checkpointSession.mockResolvedValueOnce({
      alreadyCheckpointed: true,
      sessionId,
      monotonicId: 2,
    });
    const successor = await hosts.forAssignment(epoch2);

    await expect(successor.checkpoint(sessionId)).resolves.toMatchObject({
      alreadyCheckpointed: true,
      sessionId,
    });
    expect(checkpointSession).toHaveBeenCalledTimes(6);
    expect(checkpointSession.mock.calls[5][1].payload).toMatchObject({
      isolationBinding: expectedBinding,
    });
    void fixture;
  } finally {
    resetResolverForTests();
  }
}, 180_000);
